// Fast unit tests for fh-coop v2 core modules (no browser needed).
// Run with: node --test test/unit.js
const nodeTest = require('node:test');
// The pass and FAIL lines test/twins.js and run.js read (node:test's own marks are not those).
let declared = 0, passed = 0;
const test = (name, fn) => {
    declared++;
    return nodeTest(name, async (t) => {
        try { await fn(t); } catch (e) { console.log('FAIL ' + name + ': ' + String(e && e.message || e).split('\n')[0]); throw e; }
        passed++;
    });
};
process.on('exit', () => { if (!process.exitCode && declared && passed === declared) console.log(`all ${passed} passed`); });
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

const ROOT = path.join(__dirname, '..');

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'fh-unit-' + prefix + '-'));
}

function withEnv(vars, fn) {
    const prev = {};
    for (const k of Object.keys(vars)) {
        prev[k] = process.env[k];
        if (vars[k] === undefined || vars[k] === null) delete process.env[k];
        else process.env[k] = String(vars[k]);
    }
    const restore = () => {
        for (const k of Object.keys(prev)) {
            if (prev[k] === undefined) delete process.env[k];
            else process.env[k] = prev[k];
        }
    };
    try {
        const res = fn();
        if (res && typeof res.then === 'function') return res.finally(restore);
        restore();
        return res;
    } catch (e) {
        restore();
        throw e;
    }
}

function freshRequire(relPath) {
    const abs = path.join(ROOT, relPath);
    delete require.cache[require.resolve(abs)];
    return require(abs);
}

test('tools/paths.js resolves OS/env data paths and migrates non-destructively', () => {
    const tmp = makeTempDir('paths');
    try {
        const customData = path.join(tmp, 'appdata');
        withEnv({ FH_DATA: customData, FH_SAVES: null, FH_SETTINGS: null, FH_MIND_FILE: null, FH_HERMES_DIR: null, FH_PORTABLE: null }, () => {
            const paths = freshRequire('tools/paths.js');
            assert.equal(paths.dataDir(), path.resolve(customData));
            assert.equal(paths.savesDir(), path.join(path.resolve(customData), 'saves'));
            assert.equal(paths.settingsFile(), path.join(path.resolve(customData), 'settings.json'));
            assert.equal(paths.mindFile(), path.join(path.resolve(customData), 'partner-mind.json'));
            assert.equal(paths.partnersDir(), path.join(path.resolve(customData), 'partners'));

            const legacyData = path.join(tmp, 'legacy-data');
            const dstData = path.join(tmp, 'target-data');
            fs.mkdirSync(path.join(legacyData, 'saves', 'players', 'ann'), { recursive: true });
            fs.writeFileSync(path.join(legacyData, 'saves', 'players', 'ann', 'file1.rpgsave'), 'legacy-save');
            fs.writeFileSync(path.join(legacyData, 'partner-mind.json'), '{"brain":"anthropic"}');

            // Pre-existing file in target saves directory must prevent overwriting or deleting.
            fs.mkdirSync(path.join(dstData, 'saves', 'players', 'ann'), { recursive: true });
            fs.writeFileSync(path.join(dstData, 'saves', 'players', 'ann', 'file1.rpgsave'), 'newer-save');
            fs.writeFileSync(path.join(dstData, 'partner-mind.json'), '{"brain":"openai"}');

            assert.equal(paths.migrateLegacy(legacyData, dstData), false);
            assert.equal(fs.readFileSync(path.join(dstData, 'saves', 'players', 'ann', 'file1.rpgsave'), 'utf8'), 'newer-save');
            assert.equal(fs.readFileSync(path.join(dstData, 'partner-mind.json'), 'utf8'), '{"brain":"openai"}');

            // Migrates cleanly into empty destination without removing source files.
            const freshDst = path.join(tmp, 'fresh-dst');
            assert.equal(paths.migrateLegacy(legacyData, freshDst), true);
            assert.equal(fs.readFileSync(path.join(freshDst, 'saves', 'players', 'ann', 'file1.rpgsave'), 'utf8'), 'legacy-save');
            assert.equal(fs.readFileSync(path.join(legacyData, 'saves', 'players', 'ann', 'file1.rpgsave'), 'utf8'), 'legacy-save');

            // Partial saves migration: preserves existing destination saves, copies missing players/runs,
            // skips parked/ when destination parked/ already exists, and records .migrated-sources.json
            // so a second run does not resurrect deleted files.
            const partialSrc = path.join(tmp, 'partial-legacy-data');
            const partialDst = path.join(tmp, 'partial-target-data');
            fs.mkdirSync(path.join(partialSrc, 'saves', 'players', 'existing'), { recursive: true });
            fs.mkdirSync(path.join(partialSrc, 'saves', 'players', 'oldhero'), { recursive: true });
            fs.mkdirSync(path.join(partialSrc, 'saves', 'runs', 'r1'), { recursive: true });
            fs.mkdirSync(path.join(partialSrc, 'saves', 'parked'), { recursive: true });
            fs.writeFileSync(path.join(partialSrc, 'saves', 'players', 'existing', 'file1.rpgsave'), 'old-existing');
            fs.writeFileSync(path.join(partialSrc, 'saves', 'players', 'oldhero', 'file1.rpgsave'), 'old-hero-save');
            fs.writeFileSync(path.join(partialSrc, 'saves', 'runs', 'r1', 'world.json'), '{"run":1}');
            fs.writeFileSync(path.join(partialSrc, 'saves', 'parked', 'oldhero.json'), '{"parked":1}');

            fs.mkdirSync(path.join(partialDst, 'saves', 'players', 'existing'), { recursive: true });
            fs.mkdirSync(path.join(partialDst, 'saves', 'parked'), { recursive: true });
            fs.writeFileSync(path.join(partialDst, 'saves', 'players', 'existing', 'file1.rpgsave'), 'newer-existing');

            assert.equal(paths.migrateLegacy(partialSrc, partialDst), true);
            assert.equal(fs.readFileSync(path.join(partialDst, 'saves', 'players', 'existing', 'file1.rpgsave'), 'utf8'), 'newer-existing');
            assert.equal(fs.readFileSync(path.join(partialDst, 'saves', 'players', 'oldhero', 'file1.rpgsave'), 'utf8'), 'old-hero-save');
            assert.equal(fs.readFileSync(path.join(partialDst, 'saves', 'runs', 'r1', 'world.json'), 'utf8'), '{"run":1}');
            assert.equal(fs.existsSync(path.join(partialDst, 'saves', 'parked', 'oldhero.json')), false);
            const sources = JSON.parse(fs.readFileSync(path.join(partialDst, '.migrated-sources.json'), 'utf8'));
            assert.ok(Array.isArray(sources) && sources.length === 1);

            fs.rmSync(path.join(partialDst, 'saves', 'players', 'oldhero', 'file1.rpgsave'));
            assert.equal(paths.migrateLegacy(partialSrc, partialDst), false);
            assert.equal(fs.existsSync(path.join(partialDst, 'saves', 'players', 'oldhero', 'file1.rpgsave')), false);
        });

        withEnv({ FH_DATA: null, FH_PORTABLE: '1' }, () => {
            const paths = freshRequire('tools/paths.js');
            assert.equal(paths.dataDir(), path.join(ROOT, 'data'));
        });
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('tools/version.js exposes PROTOCOL_VERSION 2 and p2 modPrint', () => {
    const versionMod = freshRequire('tools/version.js');
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(versionMod.PROTOCOL_VERSION, 2);
    const info = versionMod.modPrint();
    assert.deepEqual(info, { mod: 'p2', proto: 2, version: pkg.version });
});

test('tools/brain.js Anthropic native fetch handling, fallbacks, refusal, and key checks', async () => {
    const tmp = makeTempDir('brain');
    const origFetch = global.fetch;
    try {
        await withEnv({ FH_DATA: tmp, FH_MIND_FILE: path.join(tmp, 'mind.json'), ANTHROPIC_API_KEY: 'sk-ant-test-key-123456' }, async () => {
            const brainMod = freshRequire('tools/brain.js');

            // 1. Successful reply + 400 fallback dropping fallbacks and output_config
            const calls = [];
            let mode = 'fallback-then-effort';
            global.fetch = async (url, init) => {
                const body = init && init.body ? JSON.parse(init.body) : null;
                calls.push({ url: String(url), method: (init && init.method) || 'GET', body, headers: init && init.headers });
                if (url.endsWith('/v1/messages')) {
                    if (mode === 'fallback-then-effort') {
                        if (body.fallbacks) {
                            return { ok: false, status: 400, async text() { return JSON.stringify({ error: { message: 'unknown beta fallback parameter' } }); } };
                        }
                        if (body.output_config) {
                            return { ok: false, status: 400, async text() { return JSON.stringify({ error: { message: 'output_config effort unsupported' } }); } };
                        }
                        return {
                            ok: true,
                            status: 200,
                            async text() {
                                return JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"say":"Lead on"}' }] });
                            },
                        };
                    }
                    if (mode === 'refusal') {
                        return {
                            ok: true,
                            status: 200,
                            async text() {
                                return JSON.stringify({ stop_reason: 'refusal', content: [{ type: 'text', text: 'cannot' }] });
                            },
                        };
                    }
                    if (mode === 'server-error') {
                        return {
                            ok: false,
                            status: 500,
                            async text() { return JSON.stringify({ error: { message: 'overloaded' } }); },
                        };
                    }
                }
                if (url.includes('/v1/models')) {
                    if (init && init.headers && init.headers['x-api-key'] === 'good-key-123456') {
                        return { ok: true, status: 200, async text() { return '{"data":[]}'; } };
                    }
                    return { ok: false, status: 401, async text() { return '{"error":{"message":"invalid x-api-key"}}'; } };
                }
                throw new Error('Unexpected URL: ' + url);
            };

            const b = brainMod.createBrain({ brain: 'anthropic', key: 'sk-ant-test-key-123456', log() {} });
            const reply = await b.ask('note', 'Say hi');
            assert.deepEqual(reply, { say: 'Lead on' });
            assert.equal(calls.length, 3);
            assert.ok(calls[0].body.fallbacks && calls[0].body.output_config);
            assert.ok(!calls[1].body.fallbacks && calls[1].body.output_config);
            assert.ok(!calls[2].body.fallbacks && !calls[2].body.output_config);

            mode = 'refusal';
            const refused = await b.ask('note', 'Blocked?');
            assert.equal(refused, null);

            mode = 'server-error';
            const errored = await b.ask('note', 'Boom?');
            assert.equal(errored, null);

            assert.equal(await brainMod.checkMind({ brain: 'anthropic', key: 'good-key-123456' }), '');
            assert.equal(await brainMod.checkMind({ brain: 'anthropic', key: 'bad-key-123456' }), 'That key was refused.');
            b.close();

            const settingsPath = path.join(tmp, 'settings.json');
            const emptyMind = path.join(tmp, 'empty-mind.json');
            for (const [partner, wantCurrent, wantModel] of [
                [{ brain: 'ollama', model: 'qwen-test' }, 'ollama', 'qwen-test'],
                [{ brain: 'openai', url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }, 'openai', 'gpt-4o-mini'],
                [{ brain: 'openai', url: 'http://127.0.0.1:19999/v1', model: 'local-7b' }, 'openai-url', 'local-7b'],
            ]) {
                fs.writeFileSync(settingsPath, JSON.stringify({ partner }));
                await withEnv({ FH_DATA: tmp, FH_SETTINGS: settingsPath, FH_MIND_FILE: emptyMind, FH_MIND: null }, async () => {
                    freshRequire('tools/paths.js');
                    freshRequire('tools/find-game.js');
                    const isolatedBrain = freshRequire('tools/brain.js');
                    const m = await isolatedBrain.minds();
                    assert.equal(m.current, wantCurrent);
                    assert.equal(m.model, wantModel);
                });
            }
        });
    } finally {
        for (const rel of ['tools/paths.js', 'tools/find-game.js', 'tools/brain.js']) {
            try { delete require.cache[require.resolve(path.join(ROOT, rel))]; } catch (e) { /* uncached */ }
        }
        global.fetch = origFetch;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

function createMockSocket() {
    const ws = new EventEmitter();
    ws.readyState = 1;
    ws.bufferedAmount = 0;
    ws.binaryBufferedAmount = 0;
    ws.sent = [];
    ws.send = (raw, opts, cb) => {
        if (typeof opts === 'function') { cb = opts; opts = null; }
        if (!(opts && opts.binary) && typeof raw === 'string') {
            ws.sent.push(JSON.parse(raw));
        } else {
            ws.sent.push(raw);
        }
        if (typeof cb === 'function') cb();
    };
    ws.close = () => {
        ws.readyState = 3;
        ws.emit('close');
    };
    ws.terminate = () => ws.close();
    ws.last = (t) => {
        for (let i = ws.sent.length - 1; i >= 0; i--) {
            if (ws.sent[i] && ws.sent[i].t === t) return ws.sent[i];
        }
        return null;
    };
    ws.all = (t) => ws.sent.filter((m) => m && m.t === t);
    ws.pushJson = (obj) => ws.emit('message', Buffer.from(JSON.stringify(obj)), false);
    return ws;
}

test('room.js lobby claim, world?, ONCE dedupe, savepoint/savefail, park/park!, and chat dedupe', async () => {
    const tmp = makeTempDir('room');
    const { Room } = require('../room');
    try {
        const room = new Room(tmp);
        const wsHost = createMockSocket();
        const wsJoiner = createMockSocket();
        room.accept(wsHost, true);
        room.accept(wsJoiner, false);

        wsHost.pushJson({ t: 'name', name: 'Ann', token: 'tok-ann' });
        wsJoiner.pushJson({ t: 'name', name: 'Bo', token: 'tok-bo' });
        assert.equal(wsHost.last('nameok').name, 'Ann');
        assert.equal(wsJoiner.last('nameok').name, 'Bo');

        // Host sets New run as Cahara (661) and picks D'arce (662) via claim
        wsHost.pushJson({ t: 'lobby', do: 'run', run: { kind: 'new' }, pick: 661 });
        wsHost.pushJson({ t: 'lobby', do: 'claim', pick: 662 });
        assert.equal(wsHost.last('lobby').rows[1].pick, 662);

        // Joiner tries claiming 662 (taken by host) -> refused
        wsJoiner.pushJson({ t: 'lobby', do: 'claim', pick: 662, ready: true });
        assert.match(wsJoiner.last('lobbyno').why, /taken/i);

        // Joiner claims Enki (663) -> atomic pick + ready
        wsJoiner.pushJson({ t: 'lobby', do: 'claim', pick: 663, ready: true });
        assert.equal(wsJoiner.last('lobby').rows[2].pick, 663);
        assert.equal(wsJoiner.last('lobby').rows[2].ready, true);

        // Re-claiming without unready is refused; unready then claim switches cleanly
        wsJoiner.pushJson({ t: 'lobby', do: 'claim', pick: 664, ready: true });
        assert.match(wsJoiner.last('lobbyno').why, /Unready/);
        wsJoiner.pushJson({ t: 'lobby', do: 'ready', on: false });
        wsJoiner.pushJson({ t: 'lobby', do: 'claim', pick: 664, ready: true });
        assert.equal(wsJoiner.last('lobby').rows[2].pick, 664);

        // Start & world? founding + joining + clash
        wsHost.pushJson({ t: 'lobby', do: 'start' });
        assert.equal(wsHost.last('go').t, 'go');
        assert.equal(wsJoiner.last('go').t, 'go');

        wsHost.pushJson({ t: 'world?', how: 'new', ini: [662], rules: { loot: true } });
        const hostWorld = wsHost.last('world');
        assert.equal(hostWorld.founded, true);
        assert.equal(hostWorld.mode, 'found');
        const runId = hostWorld.runId;

        wsJoiner.pushJson({ t: 'world?', how: 'new', ini: [662] });
        assert.equal(wsJoiner.last('worldclash').name, 'Ann');

        wsJoiner.pushJson({ t: 'world?', how: 'new', ini: [664] });
        assert.equal(wsJoiner.last('world').mode, 'join');
        assert.equal(wsJoiner.last('world').runId, runId);

        // Late join via claim(join: true) for a 3rd player on founded run
        const wsThird = createMockSocket();
        room.accept(wsThird, false);
        wsThird.pushJson({ t: 'name', name: 'Cy', token: 'tok-cy' });
        wsThird.pushJson({ t: 'lobby', do: 'claim', pick: 661, join: true });
        assert.equal(wsThird.last('go').t, 'go');
        wsThird.pushJson({ t: 'world?', how: 'load', runId: 'other-run-id', ini: [661], stamp: 1 });
        assert.equal(wsThird.last('world').other, true);

        // ONCE variable dedupe (from client/census.json): first throw stands, second is corrected
        const census = JSON.parse(fs.readFileSync(path.join(ROOT, 'client', 'census.json'), 'utf8'));
        const onceVar = census.once && census.once[0];
        assert.ok(Number.isInteger(onceVar), 'census once array has at least one variable');
        wsHost.pushJson({ t: 'w', w: [['va', onceVar, 7]] });
        assert.equal(room.world.va[onceVar], 7);
        wsJoiner.pushJson({ t: 'w', w: [['va', onceVar, 99]] });
        assert.equal(room.world.va[onceVar], 7);
        assert.deepEqual(wsJoiner.last('w').w, [['va', onceVar, 7]]);

        // Chat dedupe: same chat id delivered twice broadcasts once, ACKs both
        const prevChatCount = wsJoiner.all('chat').length;
        wsHost.pushJson({ t: 'chat', id: 'c1', text: 'hello' });
        wsHost.pushJson({ t: 'chat', id: 'c1', text: 'hello' });
        assert.equal(wsHost.all('chatok').length, 2);
        assert.equal(wsJoiner.all('chat').length, prevChatCount + 1);

        // savepoint success & savefail when runDir collides with a regular file
        wsHost.pushJson({ t: 'savepoint', stamp: 100 });
        assert.equal(fs.existsSync(path.join(tmp, 'runs', runId, 'world@100.json')), true);
        assert.equal(wsJoiner.last('savepoint').stamp, 100);

        fs.mkdirSync(path.join(tmp, 'runs'), { recursive: true });
        room.runId = 'blocked-run';
        fs.writeFileSync(path.join(tmp, 'runs', 'blocked-run'), 'not-a-dir');
        wsHost.pushJson({ t: 'savepoint', stamp: 200 });
        assert.equal(wsHost.last('savefail').stamp, 200);
        room.runId = runId;

        // park / park? / park! validation and cross-run isolation
        wsJoiner.pushJson({ t: 'park', runId: '', blob: 'x', n: 1 });
        assert.equal(wsJoiner.last('parkno').why, 'incomplete checkpoint');
        wsJoiner.pushJson({ t: 'park', runId: 'wrong-run', blob: JSON.stringify({ coop: { runId: 'wrong-run' } }), n: 2 });
        assert.equal(wsJoiner.last('parkno').why, 'incomplete checkpoint');

        const state = { coop: { runId } };
        for (const k of ['system', 'screen', 'timer', 'switches', 'variables', 'selfSwitches', 'actors', 'party', 'map', 'player']) state[k] = { '@': 'Game_' + k };
        state.map._mapId = 1;
        const blob = JSON.stringify(state);
        wsJoiner.pushJson({ t: 'park', runId, blob, n: 3 });
        assert.equal(wsJoiner.last('parkok').n, 3);
        // parkGz: the same checkpoint gzipped in base64 is stored as the plain blob; garbage is refused.
        assert.equal(wsJoiner.last('hello').parkGz, true);
        wsJoiner.pushJson({ t: 'park', runId, gz: require('zlib').gzipSync(blob).toString('base64'), n: 4 });
        assert.equal(wsJoiner.last('parkok').n, 4);
        assert.equal(JSON.parse(fs.readFileSync(room.parkFile('Bo'), 'utf8')).blob, blob);
        wsJoiner.pushJson({ t: 'park', runId, gz: Buffer.from('not gzip').toString('base64'), n: 5 });
        assert.equal(wsJoiner.last('parkno').why, 'incomplete checkpoint');
        // Keep the last durable checkpoint until the exact tail arrives. A plain
        // send-home in the middle must win even if the old tail is replayed.
        assert.equal(wsJoiner.last('hello').parkParts, true);
        const longer = JSON.stringify({ ...state, extra: 'x'.repeat(15000) });
        const packed = require('zlib').gzipSync(longer, { level: 0 }).toString('base64');
        const part = 12 * 1024, first = { t: 'park', runId, part: 0, more: true, gz: packed.slice(0, part) };
        const last = { t: 'park', runId, part, more: false, gz: packed.slice(part) };
        const disk = () => fs.readFileSync(room.parkFile('Bo'), 'utf8');
        const previous = disk();
        wsJoiner.pushJson({ ...first, n: 6 });
        assert.equal(wsJoiner.last('parknext').part, part);
        assert.equal(wsJoiner.last('parknext').n, 6);
        assert.equal(wsJoiner.last('parkok').n, 4);
        assert.equal(disk(), previous);
        wsJoiner.pushJson({ ...last, n: 6 });
        assert.equal(wsJoiner.last('parkok').n, 6);
        assert.equal(JSON.parse(disk()).blob, longer);
        const intact = disk();
        for (const bad of [{ n: 9 }, { part: part + 4 }, { runId: 'wrong' }, { gz: 'x'.repeat(part + 1) }]) {
            wsJoiner.pushJson({ ...first, n: 7 });
            const refused = wsJoiner.all('parkno').length;
            wsJoiner.pushJson({ ...last, n: 7, ...bad });
            assert.equal(wsJoiner.all('parkno').length, refused + 1);
            assert.equal(disk(), intact);
        }
        wsJoiner.pushJson({ ...first, n: 10 });
        wsJoiner.pushJson({ t: 'park', runId, blob, n: 11 });
        wsJoiner.pushJson({ ...last, n: 10 });
        assert.equal(wsJoiner.last('parkok').n, 11);
        assert.equal(JSON.parse(disk()).blob, blob);
        wsJoiner.pushJson({ ...first, n: 12 });
        wsJoiner.pushJson({ t: 'park!' });
        assert.equal(wsJoiner.last('parkdata').blob, null);
        wsJoiner.close();
        const retry = createMockSocket();
        room.accept(retry, false);
        retry.pushJson({ t: 'name', name: 'Bo', token: 'tok-bo' });
        retry.pushJson({ t: 'park?' });
        assert.equal(retry.last('parked').has, true);
        retry.pushJson({ t: 'park!' });
        assert.equal(retry.last('parkdata').blob, blob);
        retry.pushJson({ t: 'park?' });
        assert.equal(retry.last('parked').has, true);

        // Cross-run checkpoint is hidden and rejected when a different run is founded
        room.runId = 'other-run-active';
        retry.pushJson({ t: 'park?' });
        assert.equal(retry.last('parked').has, false);
        retry.pushJson({ t: 'park!' });
        assert.equal(retry.last('parkdata').blob, null);
        retry.pushJson({ t: 'world?', how: 'park', ini: [664], runId });
        assert.equal(retry.last('worldbusy').runId, 'other-run-active');

        room.runId = runId;
        retry.pushJson({ t: 'world?', how: 'park', ini: [664], runId: room.runId });
        retry.pushJson({ t: 'leftworld' });
        retry.pushJson({ t: 'park?' });
        assert.equal(retry.last('parked').has, false);

        room.persist();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('relay/server.js and tools/relay-client.js parse targets, relay text+binary to multiple joiners, and clean up', async () => {
    const { startRelay, normalizeCode } = require('../relay/server');
    const { RelayHost, parseTarget } = require('../tools/relay-client');

    // parseTarget cases
    const codeTarget = parseTarget('k7m-2p9', 'https://relay.example.workers.dev/');
    assert.deepEqual(codeTarget, {
        kind: 'code',
        code: 'K7M2P9',
        display: 'K7M-2P9',
        wsOrigin: 'wss://relay.example.workers.dev',
        httpOrigin: 'https://relay.example.workers.dev',
        link: 'K7M-2P9',
    });
    const lanDefault = parseTarget('192.168.1.42', '');
    assert.deepEqual(lanDefault, { kind: 'url', origin: 'http://192.168.1.42:8420', key: '', link: 'http://192.168.1.42:8420/' });
    const lanPort = parseTarget('192.168.1.42:9000/?k=abcd', '');
    assert.deepEqual(lanPort, { kind: 'url', origin: 'http://192.168.1.42:9000', key: 'abcd', link: 'http://192.168.1.42:9000/?k=abcd' });
    const fullUrl = parseTarget('https://abc.trycloudflare.com/?k=deadbeef', '');
    assert.deepEqual(fullUrl, { kind: 'url', origin: 'https://abc.trycloudflare.com', key: 'deadbeef', link: 'https://abc.trycloudflare.com/?k=deadbeef' });
    assert.equal(normalizeCode('bad!'), '');

    const relay = await startRelay(0);
    const httpOrigin = 'http://127.0.0.1:' + relay.port;
    const getJson = (pathname) => new Promise((resolve, reject) => {
        const req = http.get(httpOrigin + pathname, { agent: false }, (res) => {
            let text = '';
            res.on('data', (d) => { text += d; });
            res.on('end', () => {
                try { resolve({ status: res.statusCode, json: JSON.parse(text) }); }
                catch (e) { reject(new Error(res.statusCode + ': ' + text + ' (' + e.message + ')')); }
            });
        });
        req.on('error', reject);
    });

    const hostSockets = [];
    const host = new RelayHost(relay.url, (vs) => {
        hostSockets.push(vs);
        vs.on('message', (data, isBinary) => {
            if (!isBinary) vs.send('echo:' + data);
            else vs.send(Buffer.concat([Buffer.from([99]), data]), { binary: true });
        });
    });

    try {
        const h1 = await getJson('/health');
        assert.equal(h1.status, 200);
        assert.equal(h1.json.rooms, 0);
        const p404 = await getJson('/probe/ABCDEF');
        assert.equal(p404.status, 404);

        const formatted = await host.start();
        assert.match(formatted, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/);

        const p200 = await getJson('/probe/' + host.code);
        assert.equal(p200.status, 200);
        assert.equal(p200.json.ok, true);

        const connectJoiner = (name) => new Promise((resolve, reject) => {
            const ws = new WebSocket(relay.url + '/join/' + host.code + '?name=' + name);
            ws.inbox = [];
            ws.on('message', (d, isBinary) => ws.inbox.push({ d, isBinary }));
            ws.on('open', () => resolve(ws));
            ws.on('error', reject);
        });

        const j1 = await connectJoiner('Ann');
        const j2 = await connectJoiner('Bo');

        const waitForMsg = (ws, pred) => new Promise((resolve, reject) => {
            const deadline = setTimeout(() => reject(new Error('msg timeout')), 3000);
            const check = () => {
                const hit = ws.inbox.find(pred);
                if (hit) { clearTimeout(deadline); resolve(hit); }
                else setTimeout(check, 20);
            };
            check();
        });

        j1.send('hi-from-j1');
        j2.send(Buffer.from([1, 2, 3]), { binary: true });

        const r1 = await waitForMsg(j1, (m) => !m.isBinary);
        assert.equal(r1.d.toString('utf8'), 'echo:hi-from-j1');
        const r2 = await waitForMsg(j2, (m) => m.isBinary);
        assert.deepEqual(Array.from(r2.d), [99, 1, 2, 3]);

        const hostCode = host.code;
        j1.close();
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(host.clients.size, 1);

        const closedPromise = new Promise((resolve) => j2.on('close', () => resolve(true)));
        host.stop();
        assert.equal(await closedPromise, true);
        await new Promise((r) => setTimeout(r, 80));
        const after = await getJson('/probe/' + hostCode);
        assert.equal(after.status, 404);
    } finally {
        host.stop();
        await relay.close();
    }
});

test('room.js hello advertises mcast and onBinary fans out kind=3 multicast frames cleanly', () => {
    const tmp = makeTempDir('mcast');
    const { Room } = require('../room');
    try {
        const room = new Room(tmp);
        const ws1 = createMockSocket();
        const ws2 = createMockSocket();
        const ws3 = createMockSocket();
        room.accept(ws1, true);
        room.accept(ws2, false);
        room.accept(ws3, false);

        assert.equal(ws1.last('hello').mcast, true);
        assert.equal(ws2.last('hello').mcast, true);

        const before1 = ws1.sent.length;
        const before2 = ws2.sent.length;
        const before3 = ws3.sent.length;

        // Peer 1 multicasts to peers [2, 3, 2 (dup), 1 (self), 99 (missing)]
        room.onBinary(room.peers.get(1), Buffer.from([3, 5, 2, 3, 2, 1, 99, 0xaa, 0xbb, 0xcc]));
        assert.equal(ws1.sent.length, before1);
        assert.equal(ws2.sent.length, before2 + 1);
        assert.equal(ws3.sent.length, before3 + 1);
        assert.deepEqual(Array.from(ws2.sent[ws2.sent.length - 1]), [2, 1, 0xaa, 0xbb, 0xcc]);
        assert.deepEqual(Array.from(ws3.sent[ws3.sent.length - 1]), [2, 1, 0xaa, 0xbb, 0xcc]);

        // Malformed multicast frames (count=0, count=9, truncated payload) are dropped silently.
        room.onBinary(room.peers.get(1), Buffer.from([3, 0, 0x01, 0x02]));
        room.onBinary(room.peers.get(1), Buffer.from([3, 9, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0x01]));
        room.onBinary(room.peers.get(1), Buffer.from([3, 2, 2, 3]));
        assert.equal(ws2.sent.length, before2 + 1);
        assert.equal(ws3.sent.length, before3 + 1);

        // Unicast kind=2 still works unchanged for 0.2.4 mixed sessions.
        room.onBinary(room.peers.get(2), Buffer.from([2, 3, 0x11, 0x22]));
        assert.equal(ws3.sent.length, before3 + 2);
        assert.deepEqual(Array.from(ws3.sent[ws3.sent.length - 1]), [2, 2, 0x11, 0x22]);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('tools/system-ca.js loads system roots cleanly', () => {
    const tls = require('node:tls');
    const mod = freshRequire('tools/system-ca.js');
    const ok = mod.trustSystem();
    assert.equal(typeof ok, 'boolean');
    if (typeof tls.getCACertificates === 'function' && typeof tls.setDefaultCACertificates === 'function' && tls.getCACertificates('system').length > 0) {
        assert.equal(ok, true);
    }
});

test('older Linux Node gets the installed roots at startup and preserves explicit extra roots', () => {
    const { linuxBundle } = require('../tools/system-ca');
    const file = '/etc/pki/tls/certs/ca-bundle.crt';
    const exists = (p) => p === file;
    assert.equal(linuxBundle('linux', false, '', exists), file);
    assert.equal(linuxBundle('linux', false, '', () => false), '');
    assert.equal(linuxBundle('linux', true, '', exists), '');
    assert.equal(linuxBundle('linux', false, '/etc/custom.pem', exists), '');
    assert.equal(linuxBundle('darwin', false, '', exists), '');
});

test('cloud staging refuses unaudited paths and bytes from a different build', () => {
    const { verifyCloudExe } = require('../tools/package');
    const tmp = makeTempDir('artifact');
    try {
        const top = 'FearAndHunger-Together', file = path.join(tmp, top, 'Fear & Hunger Together.exe');
        const archive = path.join(tmp, 'candidate.zip');
        fs.mkdirSync(path.dirname(file));
        fs.writeFileSync(file, Buffer.from([77, 90, 0, 128, 255]));
        require('child_process').execFileSync('tar', ['-a', '-cf', archive, top], { cwd: tmp });
        verifyCloudExe(file, archive);
        fs.appendFileSync(file, 'other build');
        assert.throws(() => verifyCloudExe(file, archive), /differs from the Windows ZIP/);
        fs.appendFileSync(file, ROOT);
        assert.throws(() => verifyCloudExe(file, archive), /failed binary audit/);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('census excludes troop-only switches, throne/Trortur/death-trap/curse/infection entries, and TerraxLighting D lights', () => {
    const census = JSON.parse(fs.readFileSync(path.join(ROOT, 'client', 'census.json'), 'utf8'));
    const sw = new Set(census.sw);
    const va = new Set(census.va);
    const ssPrivate = new Set(census.ssPrivate || []);
    // Bug #7: battle-only switches touched exclusively in Troops.json (plus battle-only CommonEvents
    // like Blood Golem, wizard_summon, Escape_plan!) must never sync.
    for (const id of [80, 373, 374, 376, 377, 378, 379, 1807, 1808, 2002, 2003, 2185, 2766]) {
        assert.equal(sw.has(id), false, `battle-only switch ${id} must not be shared`);
    }
    // Bug #9 / #2 / 0.2.8: local throne, Trortur hide, Nas'hrah personal burn (2086), per-player
    // god prayer/affinity reward latches (2169/2170/2172/2747), dead CE 66 write (1534),
    // Valteil/Gro-goroth boss curse switches (1728..1746), and permanent death-trap latches must stay private.
    for (const id of [1839, 1845, 2286, 2968, 2086, 2169, 2170, 2172, 2747, 1534,
        286, 287, 288, 289, 350, 351, 2103, 2104, 2105, 2794, 3038,
        1728, 1729, 1730, 1731, 1733, 1734, 1735, 1736, 1737, 1739, 1740, 1741, 1742, 1743, 1744, 1745, 1746]) {
        assert.equal(sw.has(id), false, `local/battle/death-trap switch ${id} must not be shared`);
    }
    for (let id = 230; id <= 250; id++) assert.equal(va.has(id), false, `infection var ${id} must not be shared`);
    for (let id = 261; id <= 278; id++) assert.equal(va.has(id), false, `boss curse var ${id} must not be shared`);
    assert.equal(va.has(251), true, 'va 251 (table_arms) must remain shared');
    for (const k of ['12,12,A', '12,12,B', '40,12,A', '40,12,B']) {
        assert.equal(ssPrivate.has(k), true, `Lizardman skinning self-switch ${k} must be ssPrivate`);
    }
    // Overworld-referenced progression switches must remain shared.
    for (const id of [652, 1847, 2748, 2965, 2967]) {
        assert.equal(sw.has(id), true, `progression switch ${id} must remain shared`);
    }
    // Bug #12a: TerraxLighting conditional lights (including Map 125 EV360..371 D) must be ssPrivate.
    for (let ev = 360; ev <= 371; ev++) {
        assert.equal(ssPrivate.has(`125,${ev},D`), true, `Map 125 EV${ev} TerraxLighting D must be ssPrivate`);
    }
    assert.ok(ssPrivate.size >= 700, `expected >= 700 ssPrivate entries, got ${ssPrivate.size}`);
});

test('room.js drops binary video frames once receiver binary buffer exceeds 512 KB without letting large text drop video', () => {
    const tmp = makeTempDir('backpressure');
    const { Room } = require('../room');
    try {
        const room = new Room(tmp);
        const ws1 = createMockSocket();
        const ws2 = createMockSocket();
        room.accept(ws1, true);
        room.accept(ws2, false);
        ws1.pushJson({ t: 'name', name: 'Ann', token: 't1' });
        ws2.pushJson({ t: 'name', name: 'Bo', token: 't2' });

        // 600 KB of queued text (world snapshot / save chunk) must NOT drop video when binary backlog is 0.
        ws2.bufferedAmount = 600000;
        ws2.binaryBufferedAmount = 0;
        const binStart = ws2.sent.filter((m) => Buffer.isBuffer(m)).length;
        room.onBinary(room.peers.get(1), Buffer.from([2, 2, 0x10, 0x20]));
        room.onBinary(room.peers.get(1), Buffer.from([3, 1, 2, 0x30, 0x40]));
        assert.equal(ws2.sent.filter((m) => Buffer.isBuffer(m)).length, binStart + 2, 'large queued text must not drop video frames');

        // Above 512 KB of queued binary, video drops; text control still gets delivered.
        ws2.binaryBufferedAmount = 600000;
        const binBefore = ws2.sent.filter((m) => Buffer.isBuffer(m)).length;
        room.onBinary(room.peers.get(1), Buffer.from([2, 2, 0xaa, 0xbb]));
        room.onBinary(room.peers.get(1), Buffer.from([3, 1, 2, 0xcc, 0xdd]));
        assert.equal(ws2.sent.filter((m) => Buffer.isBuffer(m)).length, binBefore, 'binary frames dropped past 512 KB binary backlog');
        const textBefore = ws2.all('chat').length;
        ws1.pushJson({ t: 'chat', id: 'bp1', text: 'still gets through' });
        assert.equal(ws2.all('chat').length, textBefore + 1, 'text control passes even when video drops');

        // Below 512 KB of queued binary, video flows normally.
        ws2.binaryBufferedAmount = 100000;
        room.onBinary(room.peers.get(1), Buffer.from([2, 2, 0xaa, 0xbb]));
        assert.equal(ws2.sent.filter((m) => Buffer.isBuffer(m)).length, binBefore + 1, 'binary frame delivered below 512 KB binary backlog');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('VirtualSocket binaryBufferedAmount ignores TYPE_TEXT backlog and tracks only TYPE_BINARY frames', () => {
    const { VirtualSocket, RelayHost } = require('../tools/relay-client');
    const host = new RelayHost('ws://127.0.0.1:1', () => {});
    const pendingCbs = [];
    const rawWs = new EventEmitter();
    rawWs.readyState = WebSocket.OPEN;
    rawWs.bufferedAmount = 700000; // simulated huge queued text snapshot
    rawWs.sent = [];
    rawWs.send = (buf, opts, cb) => {
        rawWs.sent.push(Buffer.from(buf));
        if (typeof cb === 'function') pendingCbs.push(cb);
    };
    host.ws = rawWs;
    const vs = new VirtualSocket(host, 1);

    // Sending text never inflates binaryBufferedAmount even when ws.bufferedAmount is 700 KB.
    vs.send(JSON.stringify({ t: 'world', big: 'x'.repeat(20000) }), { binary: false });
    assert.equal(vs.binaryBufferedAmount, 0);
    // Binary video still sends because binary backlog is 0 (despite 700 KB total bufferedAmount).
    vs.send(Buffer.alloc(300000, 1), { binary: true });
    assert.equal(vs.binaryBufferedAmount, 300002);
    vs.send(Buffer.alloc(300000, 2), { binary: true });
    assert.equal(vs.binaryBufferedAmount, 600004);
    // Now past 512 KB of queued binary, additional video drops while text still passes!
    const beforeDrop = rawWs.sent.length;
    vs.send(Buffer.alloc(1000, 3), { binary: true });
    assert.equal(rawWs.sent.length, beforeDrop, 'binary dropped past 512 KB binary backlog');
    vs.send(JSON.stringify({ t: 'chat', text: 'ok' }), { binary: false });
    assert.equal(rawWs.sent.length, beforeDrop + 1, 'text passes past 512 KB binary backlog');
    // Completing the binary sends clears binaryBufferedAmount back to 0.
    while (pendingCbs.length) pendingCbs.shift()();
    assert.equal(vs.binaryBufferedAmount, 0);
});

test('room.js tracks real ws._fhBinBytes via send callbacks independently of ws.bufferedAmount', () => {
    const tmp = makeTempDir('fh-bin-bytes');
    const { Room } = require('../room');
    try {
        const room = new Room(tmp);
        const makeRawWs = () => {
            const ws = new EventEmitter();
            ws.readyState = WebSocket.OPEN;
            ws.bufferedAmount = 0;
            ws._socket = {}; // matches real ws.WebSocket shape (no binaryBufferedAmount getter)
            ws.sentBin = [];
            ws.sentText = [];
            ws.cbs = [];
            ws.send = (data, opts, cb) => {
                if (opts && opts.binary) {
                    ws.sentBin.push(Buffer.from(data));
                    if (typeof cb === 'function') ws.cbs.push(cb);
                } else {
                    ws.sentText.push(String(data));
                }
            };
            ws.ping = () => {};
            ws.close = () => { ws.readyState = WebSocket.CLOSED; ws.emit('close', 1000); };
            ws.terminate = () => ws.close();
            ws.pushJson = (msg) => ws.emit('message', Buffer.from(JSON.stringify(msg)), false);
            return ws;
        };
        const ws1 = makeRawWs(), ws2 = makeRawWs();
        room.accept(ws1, true);
        room.accept(ws2, false);
        ws1.pushJson({ t: 'name', name: 'Ann', token: 'a1' });
        ws2.pushJson({ t: 'name', name: 'Bo', token: 'b1' });

        // Huge queued text (700 KB ws.bufferedAmount) must NOT drop video while _fhBinBytes is 0.
        ws2.bufferedAmount = 700000;
        room.onBinary(room.peers.get(1), Buffer.concat([Buffer.from([2, 2]), Buffer.alloc(300000, 1)]));
        room.onBinary(room.peers.get(1), Buffer.concat([Buffer.from([2, 2]), Buffer.alloc(300000, 2)]));
        assert.equal(ws2.sentBin.length, 2, 'two 300 KB video frames queued despite 700 KB text bufferedAmount');
        assert.equal(ws2._fhBinBytes, 600004);
        // Past 512 KB in _fhBinBytes, additional video drops while text still delivers.
        room.onBinary(room.peers.get(1), Buffer.from([2, 2, 0xaa, 0xbb]));
        assert.equal(ws2.sentBin.length, 2, 'video frame dropped once _fhBinBytes > 512 KB');
        const textBefore = ws2.sentText.length;
        ws1.pushJson({ t: 'chat', id: 'raw-cb-text', text: 'passes' });
        assert.equal(ws2.sentText.length, textBefore + 1);
        // Draining the send callbacks resets _fhBinBytes and resumes video delivery.
        while (ws2.cbs.length) ws2.cbs.shift()();
        assert.equal(ws2._fhBinBytes, 0);
        room.onBinary(room.peers.get(1), Buffer.from([2, 2, 0xee, 0xff]));
        assert.equal(ws2.sentBin.length, 3, 'video resumes once _fhBinBytes drains');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('relay/server.js keeps text control flowing and drops excess binary frames independently on congested joiners', async () => {
    const { startRelay, TYPE_TEXT, TYPE_BINARY } = require('../relay/server');
    const relay = await startRelay(0);
    const host = new WebSocket(relay.url + '/host');
    let joiner = null;
    try {
        const hosted = await new Promise((resolve, reject) => {
            host.once('error', reject);
            host.on('message', (d, bin) => {
                if (bin) return;
                const m = JSON.parse(d);
                if (m.t === 'hosted') resolve(m);
            });
        });
        const openP = new Promise((resolve) => {
            host.on('message', (d, bin) => {
                if (bin) return;
                const m = JSON.parse(d);
                if (m.t === '_open') resolve(m.cid);
            });
        });
        joiner = new WebSocket(`${relay.url}/join/${hosted.code}`);
        const cid = await openP;
        // Flood binary frames from host->joiner while joiner pauses TCP reads, then send text control.
        joiner._socket.pause();
        const bigBin = Buffer.concat([Buffer.from([TYPE_BINARY, cid]), Buffer.alloc(60000, 7)]);
        for (let i = 0; i < 60; i++) host.send(bigBin, { binary: true });
        const ctrl = Buffer.concat([Buffer.from([TYPE_TEXT, cid]), Buffer.from(JSON.stringify({ t: 'chat', id: 'relay-bp' }))]);
        host.send(ctrl, { binary: true });
        // Also verify joiner->host text control still arrives promptly while joiner download is paused!
        const upGot = new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('joiner->host text timed out under relay backpressure')), 2000);
            host.on('message', (d, bin) => {
                if (!bin || d.length < 2 || d[0] !== TYPE_TEXT || d[1] !== cid) return;
                if (d.subarray(2).toString('utf8').includes('relay-up-ok')) { clearTimeout(t); resolve(true); }
            });
        });
        joiner.send(JSON.stringify({ t: 'chat', id: 'relay-up-ok' }));
        assert.equal(await upGot, true);
        // Resume joiner and confirm the text control message was delivered cleanly.
        const downGot = new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('host->joiner text dropped by binary flood')), 3000);
            joiner.on('message', (d, bin) => {
                if (!bin && String(d).includes('relay-bp')) { clearTimeout(t); resolve(true); }
            });
        });
        joiner._socket.resume();
        assert.equal(await downGot, true);
    } finally {
        if (joiner) try { joiner.terminate(); } catch (e) {}
        try { host.terminate(); } catch (e) {}
        await relay.close();
    }
});
