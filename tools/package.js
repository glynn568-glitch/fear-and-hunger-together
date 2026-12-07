// Builds the zip for itch.io / GitHub releases: everything a player needs,
// none of the tests or dev-only dependencies.
//   node tools/package.js          -> dist/FearAndHunger-Together-<version>.zip (Windows, single native exe)
//   node tools/package.js --node   -> dist/FearAndHunger-Together-<version>.zip (Windows, legacy Node + launcher)
//   node tools/package.js --linux  -> dist/FearAndHunger-Together-<version>-linux.zip (Linux / Steam Deck, no .exe)
const { execFileSync } = require('child_process');
const fs = require('fs');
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
    'relay/server.js',
    'tools/paths.js', 'tools/cdp.js', 'tools/relay-client.js',
    'tools/bot.js', 'tools/bot-page.js', 'tools/brain.js', 'tools/voices.js', 'tools/find-game.js',
    'tools/version.js', 'tools/scan.js', 'tools/census.js', 'tools/lootmarks.js',
    'tools/tunnel.js',
];

function copy(rel) {
    const from = path.join(ROOT, rel), to = path.join(out, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
}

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

if (process.argv.includes('--check')) {
    const lost = missing();
    if (lost.length) { console.error('Not in the package: ' + lost.join(', ')); process.exit(1); }
    console.log('package file list complete');
    process.exit(0);
}

const lost = missing();
if (lost.length) { console.error('Not in the package: ' + lost.join(', ')); process.exit(1); }

fs.rmSync(top, { recursive: true, force: true });
fs.rmSync(zip, { force: true });

if (!linux && !legacyNode) {
    console.log('native release build...');
    execFileSync('cargo', ['build', '--release', '--manifest-path', path.join(ROOT, 'native', 'Cargo.toml')], { cwd: ROOT, stdio: 'inherit' });
    const builtExe = path.join(ROOT, 'native', 'target', 'release', 'fh-together.exe');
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
