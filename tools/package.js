// Builds the zip for itch.io / GitHub releases: everything a player needs,
// none of the tests or dev-only dependencies.
//   node tools/package.js          -> dist/FearAndHunger-Together-<version>.zip (Windows, single native exe)
//   node tools/package.js --node   -> dist/FearAndHunger-Together-<version>.zip (Windows, legacy Node + launcher)
//   node tools/package.js --linux  -> dist/FearAndHunger-Together-<version>-linux.zip (Linux / Steam Deck, no .exe)
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const NODE_VERSION = 'v24.12.0';
const TAR = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
const NODE_SHA256 = '9c125f61ae947b52e779095830f9cac267846a043ef7192183c84016aaad2812';
const version = require('../package.json').version;
const linux = process.argv.includes('--linux');
const legacyNode = process.argv.includes('--node');
const name = 'FearAndHunger-Together';
const top = path.join(ROOT, 'dist', linux ? name + '-linux' : name);
const out = path.join(top, 'app');
const zip = path.join(ROOT, 'dist', `${name}-${version}${linux ? '-linux' : ''}.zip`);

const FILES = [
    'server.js', 'room.js', 'partners.js', 'package.json', 'package-lock.json', 'README.md', 'LICENSE', 'play.sh',
    'relay/server.js', 'relay/default.txt',
    'tools/paths.js', 'tools/cdp.js', 'tools/relay-client.js', 'tools/system-ca.js',
    'tools/bot.js', 'tools/bot-page.js', 'tools/brain.js', 'tools/voices.js', 'tools/find-game.js',
    'tools/version.js', 'tools/scan.js', 'tools/census.js', 'tools/lootmarks.js',
    'tools/tunnel.js',
];

function copy(rel) {
    const from = path.join(ROOT, rel), to = path.join(out, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
}

// Importing the manifest or the upload checks must not trigger a build.
if (require.main !== module) { module.exports = { FILES, auditExe, verifyCloudExe }; return; }

// Every script a packaged one loads or starts has to be packaged too.
function missing() {
    const have = new Set(FILES.map((f) => path.normalize(f)));
    const lost = [];
    for (const f of FILES.filter((n) => n.endsWith('.js'))) {
        const dir = path.dirname(f);
        const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
        const named = [];
        for (const m of text.matchAll(/require\(['"](\.\.?\/[^'"]+)['"]\)/g)) named.push(path.join(dir, m[1]));
        for (const m of text.matchAll(/['"]([\w-]+\.js)['"]/g)) {
            for (const d of [dir, path.join(dir, 'tools')]) if (fs.existsSync(path.join(ROOT, d, m[1]))) named.push(path.join(d, m[1]));
        }
        for (let n of named) {
            n = path.normalize(n);
            if (!/\.\w+$/.test(n)) n += fs.existsSync(path.join(ROOT, n + '.js')) ? '.js' : '';
            if (!n.endsWith('.json') && !have.has(n) && fs.existsSync(path.join(ROOT, n))) lost.push(f + ' needs ' + n.replace(/\\/g, '/'));
        }
    }
    return lost;
}

function nativeIssues() {
    const problems = [];
    const cargoToml = fs.readFileSync(path.join(ROOT, 'native', 'Cargo.toml'), 'utf8');
    const pkgSection = (/\[package\]([\s\S]*?)(?:\r?\n\[|$)/.exec(cargoToml) || [])[1] || '';
    const cargoVersion = (/^\s*version\s*=\s*"([^"]+)"/m.exec(pkgSection) || [])[1] || '';
    if (cargoVersion !== version) {
        problems.push(`native/Cargo.toml version (${cargoVersion || 'missing'}) does not match package.json (${version})`);
    }
    const assetsRs = fs.readFileSync(path.join(ROOT, 'native', 'src', 'assets.rs'), 'utf8');
    const macroBlock = (/embedded_assets!\s*\(([\s\S]*?)\);/.exec(assetsRs) || [])[1] || '';
    const embedded = new Set(Array.from(macroBlock.matchAll(/"([^"]+)"/g), (m) => m[1]));
    const clientFiles = fs.readdirSync(path.join(ROOT, 'client'), { withFileTypes: true })
        .filter((d) => d.isFile() && d.name !== 'mapnames.json')
        .map((d) => d.name)
        .sort();
    for (const f of clientFiles) {
        if (!embedded.has(f)) {
            problems.push(`client/${f} is missing from embedded_assets! in native/src/assets.rs`);
        }
    }
    return problems;
}

function checkAll() {
    const lost = missing();
    if (lost.length) { console.error('Not in the package: ' + lost.join(', ')); process.exit(1); }
    const badNative = nativeIssues();
    if (badNative.length) { console.error(badNative.join('\n')); process.exit(1); }
}

if (process.argv.includes('--check')) {
    checkAll();
    console.log('package file list complete');
    process.exit(0);
}

checkAll();

fs.rmSync(top, { recursive: true, force: true });
fs.rmSync(zip, { force: true });

function nativeEnv() {
    const pairs = [];
    const addRemap = (from, to) => {
        if (!from) return;
        const resolved = path.resolve(from).replace(/[\\/]+$/, '');
        for (const v of new Set([resolved, resolved.replace(/\\/g, '/')])) {
            pairs.push(`--remap-path-prefix=${v}=${to}`);
        }
    };
    addRemap(os.homedir(), '/home');
    addRemap(process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'), '/cargo');
    addRemap(process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'), '/rustup');
    addRemap(ROOT, '/fh-coop');
    const existing = process.env.CARGO_ENCODED_RUSTFLAGS
        ? process.env.CARGO_ENCODED_RUSTFLAGS.split('\x1f').filter(Boolean)
        : (process.env.RUSTFLAGS ? process.env.RUSTFLAGS.trim().split(/\s+/).filter(Boolean) : []);
    const merged = [...existing, ...pairs];
    const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: merged.join('\x1f') };
    delete env.RUSTFLAGS;
    return env;
}

function auditExe(exePath) {
    const buf = fs.readFileSync(exePath);
    const ascii = buf.toString('latin1').toLowerCase();
    const u16 = buf.toString('utf16le').toLowerCase();
    const user = (os.userInfo().username || '').toLowerCase();
    const checks = ['powershell', 'taskkill'];
    for (const p of [os.homedir(), ROOT]) {
        if (!p) continue;
        const norm = path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
        checks.push(norm, norm.replace(/\\/g, '/'));
    }
    if (user && user.length >= 4 && !/^(user|admin|runner|runneradmin|build|test|root|system|default|public)$/.test(user)) {
        checks.push(user);
    }
    const found = [];
    for (const needle of new Set(checks.filter(Boolean))) {
        if (ascii.includes(needle) || u16.includes(needle)) found.push(needle);
    }
    if (found.length) throw new Error(`packaged exe failed binary audit (forbidden strings: ${found.join(', ')})`);
}

function verifyCloudExe(exePath, archive = zip) {
    auditExe(exePath);
    const packaged = execFileSync(TAR, ['-xOf', archive, name + '/Fear & Hunger Together.exe'], { maxBuffer: 64 * 1024 * 1024 });
    if (!packaged.equals(fs.readFileSync(exePath))) throw new Error('Cloud test executable differs from the Windows ZIP. Rebuild with node tools/package.js.');
}

if (!linux && !legacyNode) {
    console.log('native release build...');
    execFileSync('cargo', ['build', '--release', '--manifest-path', path.join(ROOT, 'native', 'Cargo.toml')], { cwd: ROOT, stdio: 'inherit', env: nativeEnv() });
    const builtExe = path.join(ROOT, 'native', 'target', 'release', 'fh-together.exe');
    auditExe(builtExe);
    fs.mkdirSync(top, { recursive: true });
    const destExe = path.join(top, 'Fear & Hunger Together.exe');
    fs.copyFileSync(builtExe, destExe);
    fs.copyFileSync(builtExe, path.join(ROOT, 'Fear & Hunger Together.exe'));
    fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(top, 'README.md'));
    fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(top, 'LICENSE'));
    fs.writeFileSync(path.join(top, '.itch.toml'), ['[[actions]]', 'name = "play"', 'path = "Fear & Hunger Together.exe"', ''].join('\n'));
    execFileSync(TAR, ['-a', '-c', '-f', zip, name], { cwd: path.dirname(top) });
    console.log(`exe: ${(fs.statSync(destExe).size / 1048576).toFixed(2)} MB`);
    console.log(`${zip}  (${(fs.statSync(zip).size / 1048576).toFixed(2)} MB)`);
    process.exit(0);
}

for (const f of FILES) copy(f);
copy('client');
fs.rmSync(path.join(out, 'client', 'mapnames.json'), { force: true });
fs.writeFileSync(path.join(out, 'settings.json'), JSON.stringify({
    game: '', relay: '', partner: { name: 'Claude', brain: '', model: '', effort: 'low', character: '', follow: '', url: '', key: '' },
}, null, 4) + '\n');

console.log('dependencies...');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
execFileSync(npm, ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: out, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: '1' } });

if (!linux) {
    console.log('Node ' + NODE_VERSION + '...');
    fs.mkdirSync(path.join(ROOT, 'dist', '.cache'), { recursive: true });
    const cache = path.join(ROOT, 'dist', '.cache', `node-${NODE_VERSION}-win-x64.zip`);
    if (!fs.existsSync(cache)) {
        execFileSync('curl', ['-sSfL', '-o', cache, `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-win-x64.zip`], { stdio: 'inherit' });
    }
    const sum = require('crypto').createHash('sha256').update(fs.readFileSync(cache)).digest('hex');
    if (sum !== NODE_SHA256) { fs.rmSync(cache, { force: true }); throw new Error('The Node download does not match nodejs.org\'s checksum; deleted it. Run again.'); }
    const unpacked = path.join(ROOT, 'dist', '.cache', `node-${NODE_VERSION}-pkg`);
    fs.rmSync(unpacked, { recursive: true, force: true });
    fs.mkdirSync(unpacked, { recursive: true });
    execFileSync(TAR, ['-xf', cache, '-C', unpacked]);
    const src = path.join(unpacked, `node-${NODE_VERSION}-win-x64`);
    fs.mkdirSync(path.join(out, 'tools', 'node'), { recursive: true });
    for (const f of ['node.exe', 'LICENSE']) fs.copyFileSync(path.join(src, f), path.join(out, 'tools', 'node', f));
    fs.rmSync(unpacked, { recursive: true, force: true });

    console.log('launcher...');
    execFileSync(process.execPath, [path.join(__dirname, 'build-launcher.js'), path.join(top, 'Fear & Hunger Together.exe')], { stdio: 'inherit' });
}

fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(top, 'README.md'));
fs.copyFileSync(path.join(ROOT, 'play.sh'), path.join(top, 'play.sh'));
fs.writeFileSync(path.join(top, '.itch.toml'), linux
    ? ['[[actions]]', 'name = "play"', 'path = "play.sh"', ''].join('\n')
    : ['[[actions]]', 'name = "play"', 'path = "Fear & Hunger Together.exe"', ''].join('\n'));

// Tar top directory under the clean folder name even for -linux build.
const stage = linux ? path.join(ROOT, 'dist', '_stage_linux') : null;
if (linux) {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    fs.renameSync(top, path.join(stage, name));
    execFileSync(TAR, ['-a', '-c', '-f', zip, name], { cwd: stage });
    fs.renameSync(path.join(stage, name), top);
    fs.rmSync(stage, { recursive: true, force: true });
} else {
    execFileSync(TAR, ['-a', '-c', '-f', zip, name], { cwd: path.dirname(top) });
}
require('./zipmode').markRunnable(zip, (n) => /(^|\/)play\.sh$/.test(n));
console.log(`${zip}  (${(fs.statSync(zip).size / 1048576).toFixed(2)} MB)`);
