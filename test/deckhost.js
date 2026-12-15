// Hosting online on Linux, as a Steam Deck does it (WSL here). Exercise the public
// room by default. FH_TEST_TUNNEL=1 also tests publishing a real Quick Tunnel.
// Always verify the first-time Linux cloudflared download, checksum and executable.
// A missing WSL installation fails the internet gate.
// Port 8547, never 8420: WSL hands its localhost ports to Windows, and a game started on Windows
// while this runs on 8420 plays on this test's server.
const { spawnSync } = require('child_process');
const { checker } = require('./common');

const check = checker();
const wsl = (script, ms) => spawnSync('wsl', ['-e', 'sh', '-c', script], { encoding: 'utf8', timeout: ms });
const probe = wsl('echo ok', 60000);
if (probe.error || !/ok/.test(probe.stdout || '')) {
    // A skip that printed PASS let the gate pass with play.sh untested (11/22 design review).
    console.log('FAIL WSL did not answer: play.sh is untested. Start WSL (wsl -e echo ok) and run again.');
    process.exit(1);
}

// This checkout, as WSL sees it (a worktree tests its own play.sh, not master's).
const REPO = '/mnt/' + require('path').resolve(__dirname, '..').replace(/^([A-Za-z]):/, (m, d) => d.toLowerCase()).replace(/\\/g, '/');
const GAME = '/mnt/d/SteamLibrary/steamapps/common/Fear & Hunger/www';
const NODE = REPO + '/tools/node-linux-x64/bin/node';
const VERSION = /const VERSION = '([^']+)'/.exec(require('fs').readFileSync(require('path').join(__dirname, '..', 'tools', 'tunnel.js'), 'utf8'))[1];

// A first-time player: no cloudflared yet. tunnel.js on its own in an empty folder fetches it there.
{
    const r = wsl(`T=$(mktemp -d); mkdir "$T/tools"; cp "${REPO}/tools/tunnel.js" "$T/tools/"
cd "$T" && "${NODE}" -e 'require(process.argv[1]).fetchCloudflared().then(() => console.log("FETCHED"), (e) => console.log("FETCHFAIL " + e.message))' "$T/tools/tunnel.js"
[ -x "$T/tools/cloudflared" ] && echo RUNNABLE
echo "SAYS $("$T/tools/cloudflared" --version 2>&1 | head -1)"
rm -rf "$T"`, 300000);
    const out = (r.stdout || '') + (r.stderr || '');
    check('cloudflared\'s Linux build downloads and matches its published checksum', /^FETCHED$/m.test(out), out.trim().slice(-400));
    check('and can be run', /^RUNNABLE$/m.test(out));
    check('it is the build tunnel.js names (' + VERSION + ')', new RegExp('^SAYS .*version ' + VERSION.replace(/\./g, '\\.') + '\\b', 'm').test(out), (out.match(/^SAYS .*$/m) || [''])[0]);
}

// Runs inside WSL. Keep the invite in this process and only pass verdicts back to Windows.
async function linuxHost(relay) {
    const { checkInvite, relayOrigin, probeRoom, guestHello, sleep } = require('./test/lib');
    const report = (name, ok) => console.log((ok ? 'OK ' : 'BAD ') + name);
    const app = 'http://localhost:8547/coop/app';
    const headers = { 'x-fh-app': '1', 'content-type': 'application/json' };
    const online = (on) => fetch(app + '/online', {
        method: 'POST', headers, body: JSON.stringify({ on, private: true }), signal: AbortSignal.timeout(90000),
    }).then((r) => r.json());
    let state, start;
    try {
        for (let tries = 0; tries < 4; tries++) {
            start = Date.now();
            state = await online(true);
            if (relay || !/gave out no link/.test(state.error || '') || tries === 3) break;
            await sleep(60000);
        }
        while (Date.now() - start < 120000 && state.mode === 'online' && !state.ready) {
            await sleep(2000);
            state = await (await fetch(app, { headers, signal: AbortSignal.timeout(10000) })).json();
        }
        report('Linux hands out a working invite within two minutes', state.ready && Date.now() - start <= 120000);
        await checkInvite(state, report, relay);
        if (relay) {
            const socket = relayOrigin().replace(/^https:/, 'wss:') + '/join/' + state.code.replace('-', '');
            report('a Linux guest reaches the game over public WSS with its room code', await guestHello(8547, socket));
        } else {
            const link = new URL(state.link);
            const hello = link.origin + '/coop/hello';
            const game = await (await fetch(hello + link.search, { signal: AbortSignal.timeout(20000) })).json();
            report('a friend reaches this game through the link', game.fh === 'together' && game.hosting === true);
            report('but not without its key', (await fetch(hello, { signal: AbortSignal.timeout(20000) })).status === 403);
        }
    } finally {
        const stopped = await online(false);
        report('Stop hosting goes back to just this PC', stopped.mode === 'local' && !stopped.link && !stopped.code);
    }
    await sleep(2000);
    if (relay) report('the public relay retires the stopped room', await probeRoom(state.code, false));
    console.log('DONE');
}

{
    const relay = process.env.FH_TEST_TUNNEL !== '1';
    const r = wsl(`set -e
cd "${REPO}"
T=$(mktemp -d); H=$T/home
trap 'rm -rf "$T"' EXIT
mkdir -p "$H/.local/share/Steam/steamapps/common/Fear & Hunger" "$T/saves" "$T/data"
echo '{"relay":""}' > "$T/data/settings.json"
printf '"libraryfolders"\\n{\\n\\t"0"\\n\\t{\\n\\t\\t"path"\\t\\t"%s"\\n\\t}\\n}\\n' "$H/.local/share/Steam" > "$H/.local/share/Steam/steamapps/libraryfolders.vdf"
ln -s "${GAME}" "$H/.local/share/Steam/steamapps/common/Fear & Hunger/www"
unset FH_RELAY_URL FH_TUNNEL_FAKE FH_SETTINGS FH_RELAY FH_JOIN FH_TEST_DEFAULT_RELAY FH_QUICK_SERVICE FH_NS FH_DOH
${relay ? '' : 'export FH_RELAY_URL=cloudflare'}
if curl -s -m 2 -o /dev/null http://localhost:8547/; then echo 'BAD another process owns the Linux test port'; exit 1; fi
HOME=$H PATH="/usr/bin:/bin" FH_DATA="$T/data" FH_SAVES="$T/saves" sh ./play.sh --no-browser --port=8547 > "$T/out" 2>&1 &
PLAY=$!
trap 'kill "$PLAY" 2>/dev/null || true; wait "$PLAY" || true; rm -rf "$T"' EXIT
for i in $(seq 1 240); do kill -0 "$PLAY"; curl -fs -o /dev/null http://localhost:8547/ && break; sleep 0.5; done
kill -0 "$PLAY"
"${NODE}" - <<'JS'
(${linuxHost.toString()})(${relay}).catch((e) => {
    console.log('BAD Linux checks failed (' + (e.cause?.code || e.code || e.name) + ')');
    process.exitCode = 1;
});
JS
echo "LEFT $(pgrep -fc '[c]loudflared tunnel .*127.0.0.1:8547')"
`, 480000);
    const out = r.stdout || '';
    for (const [, verdict, name] of out.matchAll(/^(OK|BAD) (.+)$/gm)) check(name, verdict === 'OK');
    check('Linux finished the live hosting checks', r.status === 0 && /^DONE$/m.test(out), r.error && r.error.code);
    check('no cloudflared process remains', /^LEFT 0$/m.test(out));
}
process.exit(check.finish([]));
