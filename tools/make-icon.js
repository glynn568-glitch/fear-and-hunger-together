// Pack the same dark candles used by the game window and store into the launcher.
// Keep the original pixels in the largest entry. The paper SVGs are the previous design.
//   node tools/make-icon.js
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(__dirname, 'launcher');
const icon = fs.readFileSync(path.join(ROOT, 'client', 'icon.png'));
if (icon.readUInt32BE(16) !== 256 || icon.readUInt32BE(20) !== 256) throw new Error('Expected a 256 px square icon');
const BROWSERS = [
    process.env.CHROME,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);

// ICONDIR, one 16-byte entry per image, then the PNGs themselves (Vista and later read PNG entries).
function ico(images) {
    const head = Buffer.alloc(6 + 16 * images.length);
    head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
    let offset = head.length;
    images.forEach((img, i) => {
        const e = 6 + 16 * i;
        head.writeUInt8(img.size % 256, e); head.writeUInt8(img.size % 256, e + 1);
        head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
        head.writeUInt32LE(img.data.length, e + 8); head.writeUInt32LE(offset, e + 12);
        offset += img.data.length;
    });
    return Buffer.concat([head, ...images.map((i) => i.data)]);
}

(async () => {
    const executablePath = BROWSERS.find((b) => fs.existsSync(b));
    if (!executablePath) throw new Error('needs Edge or Chrome (or CHROME=<path>)');
    const browser = await puppeteer.launch({ executablePath, headless: 'new' });
    const render = async (size) => {
        const page = await browser.newPage();
        await page.setViewport({ width: size, height: size });
        await page.setContent(`<html><body style="margin:0;background:transparent"><img width="${size}" height="${size}" src="data:image/png;base64,${icon.toString('base64')}"></body></html>`);
        const data = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
        await page.close();
        return { size, data: Buffer.from(data) };
    };
    const images = [];
    try {
        for (const size of [16, 24, 32, 48, 64, 128]) images.push(await render(size));
    } finally { await browser.close(); }
    images.push({ size: 256, data: icon });
    fs.writeFileSync(path.join(DIR, 'icon.ico'), ico(images));
    console.log('icon.ico (' + images.map((i) => i.size).join(', ') + ') from client/icon.png');
})().catch((e) => { console.error(e.message); process.exit(1); });
