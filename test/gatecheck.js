// Run on gate changes via twins.js and directly with node test/gatecheck.js.
// Keep these nested CLI runs out of every quick unit test and its broken copies.
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert/strict');

function checkGate() {
    // Exercise the real CLI, scheduler, scorer and result files in a disposable checkout.
    // Only Git metadata, twins and the game suites are fixtures. No real gate proof is touched.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-gate-'));
    try {
        const dir = path.join(tmp, 'test'), out = path.join(dir, 'out');
        fs.mkdirSync(out, { recursive: true });
        const proof = path.join(out, 'gate.json');
        const write = (file, content) => fs.writeFileSync(path.join(dir, file), content);
        for (const file of ['gate.js', 'run.js', 'lock.js']) {
            const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
            write(file, require('./twins').twinSource(process.env.FH_TWIN, 'test/' + file, src) ?? src);
        }
        write('git.cjs', "require('child_process').execFileSync = (_, args) => args[0] === 'rev-parse' ? 'fixture' : '';");
        write('twins.js', "require('fs').writeFileSync(process.env.FH_TEST_RESULT, JSON.stringify({suites:0,stood:1,broken:[],flaky:[]}));");
        for (const suite of ['join', 'humans', 'deckhost', 'lobby', 'drift']) write(suite + '.js', "console.log('all 1 passed');");
        // This worker must still be alive when lint fails. It exits only once the
        // parent has written lint's failure log. No sleep-based ordering.
        write('server.js', `
            const fs = require('fs');
            const interval = setInterval(() => {
                if (!fs.existsSync('test/out/gate/default/lint.txt')) return;
                clearInterval(interval);
                fs.writeFileSync('drained', 'yes');
                console.log('all 1 passed');
            }, 10);
            setTimeout(() => process.exit(2), 5000).unref();
        `);
        write('lint.js', `
            const fs = require('fs');
            const count = fs.existsSync('calls') ? fs.readFileSync('calls','utf8').length : 0;
            fs.appendFileSync('calls','x');
            if (!count) { console.log('FAIL first attempt'); process.exit(1); }
            if (!fs.existsSync('drained')) { console.log('FAIL retry raced a worker'); process.exit(1); }
            console.log('all 1 passed');
        `);
        const run = (...args) => require('child_process').spawnSync(process.execPath, ['-r', './test/git.cjs', 'test/gate.js', ...args], {
            cwd: tmp, encoding: 'utf8', timeout: 30000, env: { ...process.env, FH_GATE_ANYWAY: '1', FH_TEST_JOBS: '2' },
        });
        const result = (mode) => JSON.parse(fs.readFileSync(path.join(out, 'gate', mode + '.json'), 'utf8'));
        fs.writeFileSync(proof, 'old pass');
        const red = run();
        assert.equal(red.status, 1, red.stdout + red.stderr);
        assert.match(red.stdout, /lint passed alone 3 of 3/, red.stdout + red.stderr);
        assert.match(red.stdout, /SKIP rust/, 'Gate kept running after a confirmed flake');
        assert.equal(fs.existsSync(proof), false);
        assert.equal(fs.readFileSync(path.join(tmp, 'calls'), 'utf8'), 'xxxx');
        assert.deepEqual(result('default').flaky, ['lint']);
        assert.equal(result('default').suites, 2);
        assert.equal(result('default').skipped, 3);
        const green = run();
        assert.equal(green.status, 0, green.stdout + green.stderr);
        const pass = JSON.parse(fs.readFileSync(proof, 'utf8'));
        assert.equal(pass.commit, 'fixture');
        assert.equal(Object.keys(pass.results).length, 7);
        assert.equal(pass.results.internet.suites, 3);
        const duplicate = run(...Array(7).fill('default'));
        assert.match(duplicate.stderr, /only once/);
        write('lint.js', "console.log('FAIL persistent'); process.exit(1);");
        const diagnostic = run('--keep-going');
        assert.equal(diagnostic.status, 1);
        assert.equal(fs.existsSync(proof), false);
        assert.deepEqual(result('default').broken, ['lint']);
        assert.equal(result('default').skipped, 0);
        assert.match(diagnostic.stdout, /ok +internet/);
        write('twins.js', "require('fs').writeFileSync(process.env.FH_TEST_RESULT, JSON.stringify({suites:1,skipped:1,broken:[],flaky:[]}));");
        const incomplete = run();
        assert.equal(incomplete.status, 1);
        assert.match(incomplete.stdout, /FAIL twins/);
        assert.equal(fs.existsSync(proof), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

try {
    checkGate();
    console.log('all 1 passed');
} catch (e) {
    if (e.code === 'ERR_ASSERTION') console.log('FAIL gate CLI: ' + e.message);
    console.error(e.stack);
    process.exitCode = 1;
}
