// GPU-death A/B: the gate's two-player cycle (launch Chrome, two pages to the title,
// both quickStart onto the map, hold, close) on N workers at once, for a fixed time.
// node test/gpustress.js <graphite on|off> <minutes> <workers> <logfile>   (11/27: on 7 deaths in 717 cycles, off 0 in 737)
const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer-core');
const { startServer, openPlayer, waitFor, sleep, OUT } = require('./lib');
const install = require('./helpers');

const [graphite, minutes, workers, logFile] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4]), process.argv[5]];
const end = Date.now() + minutes * 60000;
const log = fs.createWriteStream(logFile, { flags: 'a' });
const say = (s) => { const l = new Date().toISOString().slice(11, 19) + ' ' + s; log.write(l + '\n'); console.log(l); };
let cycles = 0, deaths = 0, failures = 0;

async function launch(w) {
    const args = ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--window-size=900,700',
        '--use-angle=d3d11', '--ignore-gpu-blocklist',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
        '--enable-logging=stderr', '--log-level=0'];
    if (graphite === 'off') args.push('--disable-features=SkiaGraphite');
    if (graphite === 'on') args.push('--enable-features=SkiaGraphite');
    const browser = await puppeteer.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        headless: 'new', args, userDataDir: path.join(OUT, 'stress-profile-' + w) });
    browser.process().stderr.on('data', (d) => {
        for (const line of String(d).split('\n')) {
            if (/CONSOLE/.test(line) || !/gpu|GPU|Dawn|dawn|Graphite|graphite|Skia|[Dd]evice|lost|D3D|DXGI|context|exit_code/.test(line)) continue;
            log.write(`w${w} ${line.trim().slice(0, 400)}\n`);
            if (/GPU process exited unexpectedly/.test(line)) { deaths++; say(`w${w} GPU DEATH: ${line.trim().slice(0, 200)}`); }
        }
    });
    return browser;
}

async function worker(w) {
    const port = 9300 + w * 2;
    const server = await startServer(port);
    while (Date.now() < end) {
        const browser = await launch(w);
        try {
            const a = await openPlayer(browser, `http://localhost:${port}/?name=Ann`, 'A');
            const b = await openPlayer(browser, `http://localhost:${port}/?name=Bo`, 'B');
            for (const p of [a, b]) {
                await waitFor(p, () => window.SceneManager && SceneManager._scene instanceof Scene_Title && window.Coop && Coop.connected, 90000, 'title');
                await p.evaluate(install);
            }
            await a.evaluate(() => T.quickStart(1, 27, 67));
            await waitFor(a, () => T.onMap(), 60000, 'A on map');
            await a.evaluate(() => T.begin());
            await b.evaluate(() => T.quickStart(3, 28, 67));
            await waitFor(b, () => T.onMap(), 60000, 'B on map');
            await sleep(15000);
            cycles++;
        } catch (e) {
            failures++;
            say(`w${w} cycle failed: ${e.message}`);
        }
        await browser.close().catch(() => {});
    }
    server.kill();
    fs.rmSync(path.join(OUT, 'stress-profile-' + w), { recursive: true, force: true });
}

say(`start graphite=${graphite} ${minutes} min x${workers}`);
Promise.all(Array.from({ length: workers }, (_, i) => worker(i))).then(() => {
    say(`END graphite=${graphite}: cycles ${cycles}, failed ${failures}, GPU deaths ${deaths}`);
    log.end();
    process.exit(0);
});
setTimeout(() => { say(`END(hard) graphite=${graphite}: cycles ${cycles}, failed ${failures}, GPU deaths ${deaths}`); process.exit(0); }, minutes * 60000 + 180000);
