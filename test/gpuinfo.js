// What chrome://gpu says about Skia Graphite, launched the way the player's launcher does (no ANGLE flag).
// node test/gpuinfo.js [browser exe]   (default: Chrome)
const puppeteer = require('puppeteer-core');
const exe = process.argv[2] || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
(async () => {
    for (const mode of ['default', 'off']) {
        // The launcher's own switch (tools/launcher/Launcher.cs).
        const args = mode === 'off' ? ['--disable-features=Translate,SkiaGraphite'] : [];
        const b = await puppeteer.launch({ executablePath: exe, headless: false, args: ['--window-position=-2400,-2400', ...args] });
        const p = await b.newPage();
        await p.goto(/msedge/.test(exe) ? 'edge://gpu' : 'chrome://gpu');
        await new Promise((r) => setTimeout(r, 3000));
        const text = await p.evaluate(() => {
            const walk = (n) => (n.shadowRoot ? walk(n.shadowRoot) : '') + [...n.childNodes].map((c) => c.nodeType === 3 ? c.textContent : walk(c)).join(' ');
            return walk(document.body);
        });
        const backend = /Skia Backend\s*:?\s*([A-Za-z0-9]+)/.exec(text.replace(/\s+/g, ' '));
        const graphite = /Graphite\w*/.exec(text.replace(/[\s\S]*Skia Backend/, '').slice(0, 200));
        console.log(mode + ': ' + (graphite ? graphite[0] : 'Ganesh (no Graphite backend listed)') + (backend ? '' : ''));
        await b.close();
    }
})();
