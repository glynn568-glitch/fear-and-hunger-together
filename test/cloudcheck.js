// A stranger's PC far away, for real: a Windows machine in a Microsoft data centre (GitHub
// Actions, in a private repository of the owner's) joins a room hosted on this PC through
// the public relay, using the executable under test, with a clean profile and Windows' own
// certificate store. Then it does the same behind an antivirus-style HTTPS interceptor.
// See test/cloud/remote.js for what runs there.
//
//   node test/cloudcheck.js                 the published executable (dist/)
//   node test/cloudcheck.js --candidate     native/target/release/fh-together.exe
//   node test/cloudcheck.js --exe PATH [--zip MATCHING_WINDOWS_ZIP]
//   --repo OWNER/NAME   the private repository (default: <gh user>/fh-together-cloudcheck,
//                       created private on first use; it holds only test/cloud/ and the exe)
//
// Needs the GitHub CLI signed in. Uses about 10 Actions minutes of the private repo's
// monthly free allowance per run. Output lands in test/out/cloudcheck/.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { sleep, OUT, ROOT } = require('./lib');
const { checker } = require('./common');
const { startHost } = require('./friendpc');

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const DIR = path.join(OUT, 'cloudcheck');
const EXE = path.resolve(opt('exe', args.includes('--candidate') ? path.join(ROOT, 'native', 'target', 'release', 'fh-together.exe')
    : path.join(ROOT, 'dist', 'FearAndHunger-Together', 'Fear & Hunger Together.exe')));
const HOST_PORT = 8498, TAG = 'under-test';
const gh = (a, opts) => spawnSync('gh', a, { encoding: 'utf8', timeout: 120000, ...opts });
const git = (cwd, a) => spawnSync('git', a, { cwd, encoding: 'utf8', timeout: 120000 });
const must = (r, what) => { if (r.status !== 0) throw new Error(what + ': ' + (r.stderr || r.stdout || '').trim().slice(-600)); return (r.stdout || '').trim(); };

function ensureRepo() {
    const user = must(gh(['api', 'user', '--jq', '.login + " " + (.id|tostring)']), 'gh is not signed in').split(' ');
    const repo = opt('repo', user[0] + '/fh-together-cloudcheck');
    if (gh(['repo', 'view', repo, '--json', 'visibility', '--jq', '.visibility']).status !== 0) {
        must(gh(['repo', 'create', repo, '--private', '--description', 'Private: remote join checks for a co-op mod']), 'could not create ' + repo);
    }
    const vis = must(gh(['repo', 'view', repo, '--json', 'visibility', '--jq', '.visibility']), 'repo view');
    if (vis !== 'PRIVATE') throw new Error(repo + ' is ' + vis + ', not private: refusing to use it');
    // Its own clone, with only the two files, committed under the GitHub no-reply address.
    const clone = path.join(DIR, 'repo');
    if (!fs.existsSync(path.join(clone, '.git'))) {
        fs.mkdirSync(clone, { recursive: true });
        must(git(clone, ['init', '-b', 'main']), 'git init');
        must(git(clone, ['remote', 'add', 'origin', `https://github.com/${repo}.git`]), 'git remote');
    }
    git(clone, ['config', 'user.name', user[0]]);
    git(clone, ['config', 'user.email', `${user[1]}+${user[0]}@users.noreply.github.com`]);
    git(clone, ['config', 'credential.helper', '!gh auth git-credential']);
    git(clone, ['fetch', 'origin', 'main']);
    if (git(clone, ['rev-parse', '--verify', 'origin/main']).status === 0) git(clone, ['reset', '--hard', 'origin/main']);
    fs.mkdirSync(path.join(clone, '.github', 'workflows'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'cloud', 'remote.js'), path.join(clone, 'remote.js'));
    fs.copyFileSync(path.join(__dirname, 'cloud', 'workflow.yml'), path.join(clone, '.github', 'workflows', 'cloud-check.yml'));
    git(clone, ['add', '-A']);
    if (git(clone, ['diff', '--cached', '--quiet']).status !== 0) {
        must(git(clone, ['commit', '-m', 'cloud check']), 'git commit');
        must(git(clone, ['push', '-u', 'origin', 'main']), 'git push');
    }
    return repo;
}

function uploadExe(repo) {
    const staged = path.join(DIR, 'fh-together.exe');
    fs.copyFileSync(EXE, staged);
    require('../tools/package').verifyCloudExe(staged, opt('zip', undefined));
    if (gh(['release', 'view', TAG, '-R', repo]).status !== 0) {
        must(gh(['release', 'create', TAG, '-R', repo, '--title', 'executable under test', '--notes', 'replaced on every run']), 'release create');
    }
    must(gh(['release', 'upload', TAG, staged, '-R', repo, '--clobber'], { timeout: 600000 }), 'release upload');
}

(async () => {
    const check = checker();
    fs.mkdirSync(DIR, { recursive: true });
    let host;
    try {
        if (!fs.existsSync(EXE)) throw new Error('missing ' + EXE);
        const repo = ensureRepo();
        console.log(`[cloudcheck] ${path.basename(EXE)} -> private ${repo}`);
        uploadExe(repo);

        host = await startHost({ exe: EXE, port: HOST_PORT, home: path.join(DIR, 'host') });
        const head = { 'x-fh-app': '1', 'content-type': 'application/json' };
        let app = await (await fetch(`http://127.0.0.1:${HOST_PORT}/coop/app/online`, { method: 'POST', headers: head, body: JSON.stringify({ on: true, private: true }) })).json();
        for (let i = 0; i < 20 && !app.ready; i++) { await sleep(1000); app = await (await fetch(`http://127.0.0.1:${HOST_PORT}/coop/app`, { headers: head })).json(); }
        if (!app.code) throw new Error('this PC could not host: ' + JSON.stringify(app));
        const build = await (await fetch(`http://127.0.0.1:${HOST_PORT}/coop/hello`)).json();
        check('this PC hosts a room on the public relay', true);

        let state = {}, lines = [];
        const seenIds = new Set();
        for (let attempt = 0; attempt < 2; attempt++) {
            const since = new Date(Date.now() - 5000).toISOString();
            must(gh(['workflow', 'run', 'cloud-check', '-R', repo, '-f', 'code=' + app.code, '-f', 'fp=' + build.fp, '-f', 'build=' + build.build,
                '-f', 'mod=' + build.mod, '-f', 'version=' + build.version, '-f', 'tag=' + TAG]), 'workflow run');
            let id = '';
            for (let i = 0; i < 30 && !id; i++) {
                await sleep(3000);
                const r = gh(['run', 'list', '-R', repo, '-w', 'cloud-check', '-L', '5', '--json', 'databaseId,createdAt']);
                const runs = r.status === 0 ? JSON.parse(r.stdout) : [];
                id = String((runs.find((x) => x.createdAt >= since && !seenIds.has(String(x.databaseId))) || {}).databaseId || '');
            }
            if (!id) throw new Error('the cloud run did not start');
            seenIds.add(id);
            console.log(`[cloudcheck] run https://github.com/${repo}/actions/runs/${id}`);
            state = {};
            for (let i = 0; i < 120; i++) {
                await sleep(10000);
                const r = gh(['run', 'view', id, '-R', repo, '--json', 'status,conclusion']);
                if (r.status === 0) state = JSON.parse(r.stdout);
                if (state.status === 'completed') break;
            }
            const logs = gh(['run', 'view', id, '-R', repo, '--log'], { timeout: 120000 }).stdout || '';
            fs.writeFileSync(path.join(DIR, 'cloud.log'), logs);
            lines = logs.split('\n').map((l) => l.replace(/^.*?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, '')).filter((l) => /^(PASS|FAIL|cloud check on|all \d+ passed|\d+ FAILED)/.test(l));
            if (state.conclusion === 'success' || lines.length > 0) break;
            if (attempt === 0) console.log('[cloudcheck] runner failed before test started; retrying once');
        }
        for (const l of lines) console.log('  cloud: ' + l.trim());
        check('the cloud PC\'s checks all passed', state.conclusion === 'success' && lines.some((l) => /^all \d+ passed/.test(l)), state.conclusion);
        const hostLog = fs.readFileSync(path.join(DIR, 'host', 'host.log'), 'utf8');
        const joins = (hostLog.match(/player \d+ connected(?! \(this PC\))/g) || []).length;
        check('this PC saw the cloud PC join its room (directly and through the interceptor)', joins >= 2, joins + ' joins');
    } catch (e) {
        check('no step failed: ' + e.message, false);
    } finally {
        const code = check.finish([]);
        if (host) host.kill();
        process.exit(code);
    }
})();
