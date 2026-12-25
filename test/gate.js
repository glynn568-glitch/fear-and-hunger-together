// The release gate: every suite, in every way the game is really played.
//   default   as shipped: Hide my IP on, fight pictures through the host
//   rust      standalone Rust binary (FH_SERVER=rust), Hide my IP on
//   direct    Hide my IP off: fight video straight between browsers
//   join      the second player on their own PC, through their own server
//   badlink   as shipped, over a poor line: 80 ms each way and 4 Mbit/s to each player
//   internet  two people (test/humans.js) through the public room relay, and hosting on Linux
//             (test/deckhost.js): needs the internet
//   twins     each fix taken back out (test/twins.js): its suite has to fail (run first)
// Every suite runs as shipped; direct, join and badlink run the suites where the line can
// change the outcome (run.js LINE); twins run where their code changed since last caught.
// A suite that fails and then passes three times alone is flaky: named, and it blocks
// the release (his ruling 11/22). On a pass, test/out/gate.json names the commit;
// tools/release.js ships only that commit.
//   node test/gate.js              all seven, stop scheduling after a failure
//   node test/gate.js --keep-going  collect failures across all modes
//   node test/gate.js join badlink  diagnose selected modes (no gate.json is written)
const { spawnSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// True when this mode may count toward a release. A flaky suite is named by run.js
// and does not fail that run; it still blocks the gate.
function modeOk(r) {
    const broken = (r && r.broken) || [];
    const flaky = (r && r.flaky) || [];
    return !broken.length && !flaky.length;
}
// Which suites passed three times alone, for the log.
function flakyReason(results) {
    const names = [];
    for (const r of Object.values(results || {})) {
        for (const n of (r && r.flaky) || []) if (names.indexOf(n) < 0) names.push(n);
    }
    return names.length ? names.join(' ') + ' passed alone 3 of 3' : '';
}
module.exports = { modeOk, flakyReason };
if (require.main !== module) return;

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out');
const MODES = {
    // First: a check that no longer catches its bug shows in minutes, not at the end.
    // twins.js runs each suite as shipped before it trusts that suite's failure.
    twins: { runner: 'twins.js', FH_TWINS_CHANGED: '1' },
    default: { FH_TEST_RELAY: '1' },
    rust: { FH_SERVER: 'rust', FH_TEST_RELAY: '1' },
    direct: { FH_TEST_LINE: '1' },
    join: { FH_TEST_RELAY: '1', FH_TEST_JOIN: '1', FH_TEST_LINE: '1' },
    badlink: { FH_TEST_RELAY: '1', FH_LAG: '80', FH_RATE: '500000', FH_TEST_LINE: '1' },
    // The three suites have distinct ports and create independent public relay rooms.
    // The single-request limit was for Quick Tunnels. Respect a lower FH_TEST_JOBS.
    internet: { FH_TEST_RELAY: '1', FH_TEST_PUBLIC_RELAY: '1', suites: ['humans', 'deckhost', 'lobby'] },
};
const args = process.argv.slice(2);
const asked = args.filter((m) => m !== '--keep-going');
const modes = asked.length ? asked : Object.keys(MODES);
for (const m of modes) if (!Object.hasOwn(MODES, m)) throw new Error('no such mode: ' + m + ' (' + Object.keys(MODES).join(', ') + ')');
if (new Set(modes).size !== modes.length) throw new Error('Each gate mode may be requested only once');

const git = (argv) => execFileSync('git', argv, { cwd: ROOT, encoding: 'utf8' }).trim();
const commit = git(['rev-parse', 'HEAD']);
const dirty = !!git(['status', '--porcelain']);

// A full run is for a release: say now what tools/release.js would refuse at the end.
// FH_GATE_ANYWAY=1 runs it all the same (nothing can ship from that run's commit as it stands).
const full = modes.length === Object.keys(MODES).length;
const bail = full && !args.includes('--keep-going');
if (full && !process.env.FH_GATE_ANYWAY) {
    const version = require('../package.json').version;
    let last = '';
    try { last = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'public', 'package.json'), 'utf8')).version; } catch (e) { /* never released from here */ }
    const why = dirty ? 'the tree has uncommitted changes: commit first'
        : version === last ? version + ' is already released: raise the version in package.json first'
        : !fs.existsSync(path.join(ROOT, 'docs', 'releases', version + '.md')) ? 'write docs/releases/' + version + '.md first' : '';
    if (why) { console.log('GATE NOT STARTED: ' + why + '. (FH_GATE_ANYWAY=1 to run it all the same.)'); process.exit(2); }
}

const results = {};
const gateStarted = Date.now();
const progressFile = path.join(OUT, 'gate', 'progress.txt');
// An interrupted rerun must not leave an old release pass behind.
if (full) fs.rmSync(path.join(OUT, 'gate.json'), { force: true });
for (let mi = 0; mi < modes.length; mi++) {
    const mode = modes[mi];
    const logs = path.join(OUT, 'gate', mode);
    fs.rmSync(logs, { recursive: true, force: true });
    fs.mkdirSync(logs, { recursive: true });
    const result = path.join(OUT, 'gate', mode + '.json');
    // Six at a time: a suite the full machine makes flaky is rerun alone, not the gate.
    const env = Object.assign({ FH_TEST_JOBS: '6' }, process.env, {
        FH_TEST_LOGS_DIR: logs,
        FH_TEST_RESULT: result,
        FH_GATE_PROGRESS: progressFile,
        FH_GATE_MODE: `${mi + 1}/${modes.length} ${mode}`,
        FH_GATE_START: String(gateStarted),
    });
    fs.writeFileSync(progressFile, `[${mi + 1}/${modes.length} ${mode}] starting... (${Math.round((Date.now() - gateStarted) / 1000)}s total)\n`);
    for (const k of ['FH_TEST_RELAY', 'FH_TEST_JOIN', 'FH_LAG', 'FH_RATE', 'FH_TEST_TUNNEL', 'FH_TEST_LINE', 'FH_TWINS_CHANGED', 'FH_SERVER',
        'FH_TWIN', 'FH_TWIN_SLOT', 'FH_TWINS_CLEAN_RUN', 'FH_TEST_BAIL', 'FH_TEST_PUBLIC_RELAY', 'FH_TEST_DEFAULT_RELAY', 'FH_RELAY_URL',
        'FH_TUNNEL_FAKE', 'FH_TUNNEL_FAKE_DROP', 'FH_QUICK_SERVICE', 'FH_NS', 'FH_DOH', 'FH_JOIN', 'FH_SETTINGS']) delete env[k];
    const { suites, runner, ...vars } = MODES[mode];
    Object.assign(env, vars);
    if (bail) env.FH_TEST_BAIL = '1';
    // A result left over from an earlier run must never stand in for this one.
    fs.rmSync(result, { force: true });
    console.log(`\n=== ${mode}`);
    const ran = spawnSync(process.execPath, [path.join(__dirname, runner || 'run.js'), ...(suites || [])], { cwd: ROOT, env, stdio: 'inherit' });
    let r = null;
    try { r = JSON.parse(fs.readFileSync(result, 'utf8')); } catch (e) { /* no result: the run did not finish */ }
    if (!r || !Array.isArray(r.broken) || !Array.isArray(r.flaky) || !(r.suites > 0 || (mode === 'twins' && r.stood > 0))
        || (modeOk(r) && (ran.status !== 0 || r.skipped))) {
        r = { suites: 0, broken: ['(the run itself did not finish: exit ' + ran.status + ')'], flaky: [] };
    }
    results[mode] = r;
    if (bail && !modeOk(r)) {
        console.log('Release blocked in ' + mode + '. Use --keep-going for all diagnostics.');
        break;
    }
}

console.log('\n=== gate');
let pass = true;
for (const mode of modes) {
    const r = results[mode];
    if (!r) { pass = false; console.log('SKIP ' + mode); continue; }
    const broken = r.broken || [];
    const flaky = r.flaky || [];
    const ok = modeOk(r);
    pass = pass && ok;
    const detail = ok
        ? 'all ' + r.suites + ' suites' + (r.stood ? ' (' + r.stood + ' stand)' : '')
        : (broken.length
            ? 'broken: ' + (broken.join(' ') || '-') + (flaky.length ? '; ' + flakyReason({ m: r }) : '')
            : flakyReason({ m: r }));
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${mode.padEnd(8)} ${detail}${r.skipped ? ', ' + r.skipped + ' skipped' : ''}  (logs: test/out/gate/${mode}/)`);
}
try {
    const totalSec = Math.round((Date.now() - gateStarted) / 1000);
    fs.writeFileSync(progressFile, `[done] ${pass ? 'GATE PASSED' : 'GATE FAILED'} in ${Math.floor(totalSec / 60)}m ${totalSec % 60}s\n`);
} catch (e) { /* optional progress file */ }
// The tree must be the same commit, unchanged, from the first suite to the last.
const same = git(['rev-parse', 'HEAD']) === commit && !git(['status', '--porcelain']);
if (pass && full && !dirty && same) {
    fs.writeFileSync(path.join(OUT, 'gate.json'), JSON.stringify({ commit, at: new Date().toISOString(), results }, null, 1));
    console.log('GATE PASSED for ' + commit.slice(0, 7) + ': this commit may be released.');
} else {
    // A flaky or broken run must not leave an earlier pass sitting there to ship.
    if (!pass) { try { fs.unlinkSync(path.join(OUT, 'gate.json')); } catch (e) { /* none yet */ } }
    const reason = flakyReason(results);
    console.log(pass ? (dirty || !same ? 'Passed, but the tree had uncommitted changes or changed during the run: commit and run the gate again to release.' : 'Passed for the modes asked; run them all to release.') : 'GATE FAILED: ' + (reason ? reason + '. ' : '') + 'nothing ships until every mode passes.');
}
process.exit(pass ? 0 : 1);
