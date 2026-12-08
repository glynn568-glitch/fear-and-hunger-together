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

function normKey(p) {
    let resolved = path.resolve(p);
    try { resolved = fs.realpathSync(resolved); } catch (e) { /* may not exist yet */ }
    return resolved.replace(/[\\/]+$/, '').toLowerCase();
}

function readMigratedSources(file) {
    try {
        const list = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(list) ? list.filter((s) => typeof s === 'string').map((s) => s.toLowerCase()) : [];
    } catch (e) { return []; }
}

// Non-destructive recursive copy using fs.copyFileSync (avoids Node 24 cpSync/rmSync bugs on non-ASCII paths).
// Returns true only when at least one missing file was actually copied.
function copyDirIfMissing(src, dst) {
    let entries;
    try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch (e) { return false; }
    fs.mkdirSync(dst, { recursive: true });
    let copied = false;
    for (const entry of entries) {
        const from = path.join(src, entry.name);
        const to = path.join(dst, entry.name);
        if (entry.isDirectory()) {
            if (copyDirIfMissing(from, to)) copied = true;
        } else if (entry.isFile() && !fs.existsSync(to)) {
            try {
                fs.copyFileSync(from, to);
                copied = true;
            } catch (e) { /* leave original untouched */ }
        }
    }
    return copied;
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
    const srcKey = normKey(srcData);
    const dstKey = normKey(dstData);
    if (srcKey === dstKey) return false;
    let migrated = false;
    try {
        const sourcesFile = path.join(dstData, '.migrated-sources.json');
        const recorded = readMigratedSources(sourcesFile);
        if (recorded.includes(srcKey)) return false;

        const legacyRoot = path.basename(srcData).toLowerCase() === 'data' ? path.dirname(srcData) : ROOT;
        const legacySettings = fs.existsSync(path.join(legacyRoot, 'settings.json'))
            ? path.join(legacyRoot, 'settings.json')
            : path.join(ROOT, 'settings.json');
        const dataExists = fs.existsSync(srcData);
        if (!dataExists && !fs.existsSync(legacySettings)) return false;

        const legacySaves = path.join(srcData, 'saves');
        const targetSaves = path.join(dstData, 'saves');
        if (fs.existsSync(legacySaves)) {
            for (const sub of ['players', 'runs']) {
                const srcSub = path.join(legacySaves, sub);
                if (fs.existsSync(srcSub) && copyDirIfMissing(srcSub, path.join(targetSaves, sub))) {
                    migrated = true;
                }
            }
            const legacyParked = path.join(legacySaves, 'parked');
            const targetParked = path.join(targetSaves, 'parked');
            if (fs.existsSync(legacyParked) && !fs.existsSync(targetParked)) {
                if (copyDirIfMissing(legacyParked, targetParked)) migrated = true;
            }
        }
        const legacyMind = path.join(srcData, 'partner-mind.json');
        const targetMind = path.join(dstData, 'partner-mind.json');
        if (fs.existsSync(legacyMind) && !fs.existsSync(targetMind)) {
            fs.mkdirSync(dstData, { recursive: true });
            fs.copyFileSync(legacyMind, targetMind);
            migrated = true;
        }
        const targetSettings = path.join(dstData, 'settings.json');
        if (hasNonEmptySettings(legacySettings) && !fs.existsSync(targetSettings)) {
            fs.mkdirSync(dstData, { recursive: true });
            fs.copyFileSync(legacySettings, targetSettings);
            migrated = true;
        }
        for (const winDir of ['window', 'game-window']) {
            const legacyLs = path.join(srcData, winDir, 'Default', 'Local Storage');
            const targetLs = path.join(dstData, winDir, 'Default', 'Local Storage');
            if (fs.existsSync(legacyLs) && !fs.existsSync(targetLs)) {
                if (copyDirIfMissing(legacyLs, targetLs)) migrated = true;
            }
        }
        if (dataExists) {
            const finalKey = normKey(srcData);
            if (!recorded.includes(finalKey)) recorded.push(finalKey);
            fs.mkdirSync(dstData, { recursive: true });
            fs.writeFileSync(sourcesFile, JSON.stringify(recorded, null, 2) + '\n');
        }
    } catch (e) { /* never prevent startup */ }
    return migrated;
}

module.exports = { dataDir, savesDir, settingsFile, mindFile, partnersDir, migrateLegacy, ROOT };
