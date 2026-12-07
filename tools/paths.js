// User data paths outside the extracted app folder so updates never wipe
// saves or settings. Supports FH_DATA / FH_SAVES / FH_SETTINGS / FH_PORTABLE.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function isPortable() {
    if (process.env.FH_PORTABLE === '1') return true;
    try { return fs.existsSync(path.join(ROOT, '.portable')); } catch (e) { return false; }
}

function dataDir() {
    if (process.env.FH_DATA) return path.resolve(process.env.FH_DATA);
    if (isPortable()) return path.join(ROOT, 'data');
    if (process.platform === 'win32') {
        return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'FearAndHungerTogether');
    }
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Application Support', 'FearAndHungerTogether');
    }
    return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'fh-together');
}

function savesDir() {
    if (process.env.FH_SAVES) return path.resolve(process.env.FH_SAVES);
    return path.join(dataDir(), 'saves');
}

function settingsFile() {
    if (process.env.FH_SETTINGS) return path.resolve(process.env.FH_SETTINGS);
    return path.join(dataDir(), 'settings.json');
}

function mindFile() {
    if (process.env.FH_MIND_FILE) return path.resolve(process.env.FH_MIND_FILE);
    return path.join(dataDir(), 'partner-mind.json');
}

function partnersDir() {
    if (process.env.FH_HERMES_DIR) return path.resolve(process.env.FH_HERMES_DIR);
    return path.join(dataDir(), 'partners');
}

// Non-destructive recursive copy using fs.copyFileSync (avoids Node 24 cpSync/rmSync bugs on non-ASCII paths).
function copyDirIfMissing(src, dst) {
    let entries;
    try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch (e) { return; }
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of entries) {
        const from = path.join(src, entry.name);
        const to = path.join(dst, entry.name);
        if (entry.isDirectory()) {
            copyDirIfMissing(from, to);
        } else if (entry.isFile() && !fs.existsSync(to)) {
            try { fs.copyFileSync(from, to); } catch (e) { /* leave original untouched */ }
        }
    }
}

function hasNonEmptySettings(file) {
    try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        if (s.game || s.relay) return true;
        const p = s.partner || {};
        return !!(p.brain || p.key || p.url || p.character || p.follow || (p.name && p.name !== 'Claude'));
    } catch (e) { return false; }
}

function migrateLegacy(legacyDataDir, targetDataDir) {
    const srcData = path.resolve(legacyDataDir || path.join(ROOT, 'data'));
    const dstData = path.resolve(targetDataDir || dataDir());
    if (srcData.toLowerCase() === dstData.toLowerCase()) return false;
    let migrated = false;
    try {
        const legacySaves = path.join(srcData, 'saves');
        const targetSaves = path.join(dstData, 'saves');
        if (fs.existsSync(legacySaves) && !fs.existsSync(targetSaves)) {
            copyDirIfMissing(legacySaves, targetSaves);
            migrated = true;
        }
        const legacyMind = path.join(srcData, 'partner-mind.json');
        const targetMind = path.join(dstData, 'partner-mind.json');
        if (fs.existsSync(legacyMind) && !fs.existsSync(targetMind)) {
            fs.mkdirSync(dstData, { recursive: true });
            fs.copyFileSync(legacyMind, targetMind);
            migrated = true;
        }
        const legacySettings = path.join(ROOT, 'settings.json');
        const targetSettings = path.join(dstData, 'settings.json');
        if (hasNonEmptySettings(legacySettings) && !fs.existsSync(targetSettings)) {
            fs.mkdirSync(dstData, { recursive: true });
            fs.copyFileSync(legacySettings, targetSettings);
            migrated = true;
        }
    } catch (e) { /* never prevent startup */ }
    return migrated;
}

module.exports = { dataDir, savesDir, settingsFile, mindFile, partnersDir, migrateLegacy, ROOT };
