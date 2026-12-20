// Everything this PC cannot see on its own: other players' machines and lines.
//   node test/remote.js               the published builds in dist/
//   node test/remote.js --candidate   this checkout (builds Windows + Linux Rust binaries,
//                                     plus a candidate Linux download; pass --no-build to skip)
// Runs, one after another:
//   farfriend far     a Linux PC 170 ms away with loss plays a whole game with this PC (Docker)
//   farfriend swap    the same, with the Linux friend hosting and this PC joining
//   farfriend awful   the same on a 380 ms, 3% loss, 1.5 Mbit/s line
//   intercept         antivirus-style HTTPS interception on that PC, Node and Rust servers (Docker)
//   cloudcheck        a Windows PC in a Microsoft data centre joins this PC's room (GitHub Actions,
//                     private repo), plain and behind an interceptor Windows trusts
// Needs Docker Desktop, the internet and `gh` signed in. About 15-20 minutes.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const candidate = process.argv.includes('--candidate');
const noBuild = process.argv.includes('--no-build');

if (candidate && !noBuild) {
    for (const platform of ['Windows', 'Linux']) {
        console.log('\n=== package ' + platform);
        const flags = platform === 'Linux' ? ['--linux'] : [];
        const result = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'package.js'), ...flags], { cwd: ROOT, stdio: 'inherit' });
        if (result.status !== 0) {
            console.error('FAIL package ' + platform);
            process.exit(1);
        }
    }
    const interceptOut = path.join(__dirname, 'out', 'intercept');
    fs.mkdirSync(interceptOut, { recursive: true });
    console.log('\n=== build Linux candidate binary');
    const linux = spawnSync('docker', [
        'run', '--rm',
        '-v', `${ROOT}:/src:ro`,
        '-v', 'fh-cargo-registry:/usr/local/cargo/registry',
        '-v', 'fh-linux-target:/target',
        '-v', `${interceptOut}:/out`,
        '-e', 'CARGO_TARGET_DIR=/target',
        'rust:1-bookworm',
        'sh', '-c', 'cargo build --release --manifest-path /src/native/Cargo.toml && cp /target/release/fh-together /out/fh-together-candidate',
    ], { cwd: ROOT, stdio: 'inherit', timeout: 20 * 60000 });
    if (linux.status !== 0) {
        console.error('FAIL build Linux candidate binary');
        process.exit(1);
    }
}

const win = path.join(ROOT, 'native', 'target', 'release', 'fh-together.exe');
const zip = path.join(ROOT, 'dist', 'FearAndHunger-Together-' + require('../package.json').version + '-linux.zip');
if (candidate) require('../tools/package').verifyCloudExe(win);
const pair = candidate ? ['--host-exe', win, '--friend-zip', zip] : [];
const RUNS = [
    ['farfriend far', 'farfriend.js', [...pair, '--line', 'far']],
    ['farfriend swap', 'farfriend.js', [...pair, '--line', 'far', '--swap']],
    ['farfriend awful', 'farfriend.js', [...pair, '--line', 'awful']],
    ['intercept', 'intercept.js', candidate ? ['--host-exe', win, '--zip', zip] : ['--zip', require('./friendpc').latestLinuxZip(), '--rust', path.join(__dirname, 'out', 'intercept', 'fh-together-release')]],
    ['cloudcheck', 'cloudcheck.js', candidate ? ['--candidate'] : []],
];
const verdicts = [];
for (const [name, file, args] of RUNS) {
    console.log(`\n=== ${name}`);
    const r = spawnSync(process.execPath, [path.join(__dirname, file), ...args], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', timeout: 20 * 60000 });
    process.stdout.write(r.stdout || '');
    const last = ((r.stdout || '').trim().split('\n').pop() || '').trim();
    verdicts.push([name, r.status === 0 && /^all \d+ passed$/.test(last), last]);
}
console.log('\n=== remote checks');
for (const [name, ok, last] of verdicts) console.log(`${ok ? 'PASS' : 'FAIL'} ${name.padEnd(16)} ${last}`);
const failed = verdicts.filter((v) => !v[1]).length;
console.log(failed ? `${failed} FAILED` : `all ${verdicts.length} passed`);
process.exit(failed ? 1 : 0);
