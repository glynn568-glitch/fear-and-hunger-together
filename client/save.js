//=============================================================================
// fh-coop: saving. Save files live on each player's own PC (a joiner's server
// keeps them, server.js proxyStore), filed under the player's name, so nothing
// depends on one browser's storage or on who hosts tonight. When one player
// saves, the others save the same slot as soon as it is safe, and the server
// freezes a copy of the world beside it, so a reload brings everyone back to
// the same moment.
//=============================================================================
(function () {
    const cache = { name: null, exists: {}, data: {}, packed: {}, recovered: {} };
    const warned = new Set();
    let accepted = ''; // the name the host has taken from this tab, on this line

    function warnOnce(slot, text, toastMs) {
        const key = Coop.name.toLowerCase() + ':' + slot;
        if (warned.has(key)) return;
        warned.add(key);
        Coop.note(text);
        if (Coop.toast && toastMs) Coop.toast(text, toastMs);
    }

    function validGlobal(json) {
        if (!json) return null;
        try {
            const parsed = JSON.parse(json);
            return Array.isArray(parsed) ? parsed : null;
        } catch (e) { return null; }
    }

    function base() {
        return 'coop/store/' + encodeURIComponent(Coop.name) + '/';
    }

    function keyOf(savefileId) {
        return savefileId === 0 ? 'global' : 'file' + savefileId;
    }

    function routed(savefileId) {
        return savefileId >= 0 && !!Coop.name;
    }

    function ensureIndex() {
        if (cache.name === Coop.name) return;
        // The host refuses until it has taken the name; nameok asks then.
        if (accepted.toLowerCase() !== Coop.name.toLowerCase()) return;
        cache.exists = {};
        cache.data = {};
        cache.packed = {};
        cache.recovered = {};
        const res = Coop.fetchSync('GET', base() + 'index');
        if (res.status === 200) {
            try {
                for (const key of JSON.parse(res.text)) cache.exists[key] = true;
                cache.name = Coop.name;
            } catch (e) { /* retry the index */ }
        }
    }

    // A cheap check of the compressed bytes, including truncation that LZString
    // would silently accept. Older saves have no checksum.
    function checksum(data) {
        let hash = 2166136261;
        for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data.charCodeAt(i), 16777619);
        return hash >>> 0;
    }

    function matches(json, info) {
        if (!json || !info) return false;
        try {
            const c = JsonEx.parse(json);
            return c.system instanceof Game_System && c.party instanceof Game_Party &&
                c.map instanceof Game_Map && c.player instanceof Game_Player &&
                c.actors instanceof Game_Actors && c.switches instanceof Game_Switches &&
                c.variables instanceof Game_Variables && c.screen instanceof Game_Screen &&
                (info.coopRun == null || info.coopRun === (c.coop && c.coop.runId || '')) &&
                (info.coopStamp == null || info.coopStamp === (c.coop && c.coop.stamp || 0));
        } catch (e) { return false; }
    }

    function put(key, data) {
        const res = Coop.fetchSync('PUT', base() + key, data);
        if (res.status !== 204) {
            saveWhy = (res.text || '').replace(/\s+/g, ' ').trim().slice(0, 180) || ('the save was not kept (' + res.status + ')');
            throw new Error(saveWhy);
        }
        cache.exists[key] = true;
    }

    // Save the old bed and its own header together. A failed world save
    // calls putBack outside 'saving' and must never rotate the rejected bed.
    function keepPrevious(slot, old) {
        if (cache.recovered[slot] || !old.info || !matches(old.file, old.info)) return;
        const data = cache.packed[keyOf(slot)] || LZString.compressToBase64(old.file);
        const hash = checksum(data);
        if (old.info.coopChecksum != null && old.info.coopChecksum !== hash) return;
        put('previous' + slot, JSON.stringify({ info: old.info, data, hash }));
    }

    // Resolve the header *before* Continue or the lobby picks a run, character
    // or world stamp. Only protected slots need checking, once per name. Keep
    // the compressed bytes for the engine so this costs no second download.
    function checkBeds(json) {
        const info = validGlobal(json);
        if (!info) return null;
        for (let slot = 1; slot < info.length; slot++) {
            const key = keyOf(slot), previous = 'previous' + slot;
            if (!info[slot] || !cache.exists[previous]) continue;
            if (cache.exists[key]) {
                const res = Coop.fetchSync('GET', base() + key);
                if (res.status === 200) {
                    const hash = info[slot].coopChecksum;
                    if (hash == null ? matches(unpack(res.text), info[slot]) : checksum(res.text) === hash) {
                        cache.packed[key] = res.text;
                        continue;
                    }
                } else if (res.status !== 404) continue; // a connection error proves no damage
            }
            const res = Coop.fetchSync('GET', base() + previous);
            if (res.status !== 200) continue;
            let back;
            try { back = JSON.parse(res.text); } catch (e) { /* unusable copy */ }
            const file = back && typeof back.data === 'string' && checksum(back.data) === back.hash && unpack(back.data);
            if (file && matches(file, back.info)) {
                cache.recovered[slot] = true;
                cache.data[key] = file;
                info[slot] = back.info;
                warnOnce(slot, 'Slot ' + slot + ' could not be read. Using the previous save from ' + new Date(back.info.timestamp).toLocaleString() + '.', 9000);
            } else {
                warnOnce(slot, 'Slot ' + slot + ' and its previous save could not be read.');
                cache.data[key] = null;
                info[slot] = null;
            }
        }
        return JSON.stringify(info);
    }

    function unpack(data) {
        try { return LZString.decompressFromBase64(data); } catch (e) { return null; }
    }

    function loadGlobal() {
        if (cache.exists.global) {
            const res = Coop.fetchSync('GET', base() + 'global');
            if (res.status === 200) {
                const checked = checkBeds(unpack(res.text));
                if (checked !== null) {
                    cache.packed.global = res.text;
                    cache.data.global = checked;
                    return checked;
                }
            } else if (res.status !== 404) {
                return null;
            }
        }
        if (cache.exists.previous0) {
            const res = Coop.fetchSync('GET', base() + 'previous0');
            if (res.status === 200) {
                const checked = checkBeds(unpack(res.text));
                if (checked !== null) {
                    cache.recovered[0] = true;
                    cache.data.global = checked;
                    warnOnce(0, 'Save list could not be read. Using the previous copy.', 9000);
                    return checked;
                }
            } else if (res.status !== 404) {
                return null;
            }
        }
        if (cache.exists.global) {
            if (cache.exists.previous0) warnOnce(0, 'Save list and its previous copy could not be read.');
            cache.data.global = null;
        }
        return null;
    }

    let writing = null;
    const _saveToWeb = StorageManager.saveToWebStorage;
    StorageManager.saveToWebStorage = function (savefileId, json) {
        if (!routed(savefileId)) return _saveToWeb.call(this, savefileId, json);
        ensureIndex();
        const key = keyOf(savefileId);
        const data = LZString.compressToBase64(json);
        if (writing && writing.slot === savefileId) {
            keepPrevious(savefileId, writing);
            writing.checksum = checksum(data);
        }
        if (savefileId === 0 && writing && !cache.recovered[0] && cache.exists.global && cache.packed.global && validGlobal(cache.data.global)) {
            put('previous0', cache.packed.global);
        }
        put(key, data);
        if (savefileId === 0) {
            cache.packed.global = data;
            delete cache.recovered[0];
            warned.delete(Coop.name.toLowerCase() + ':0');
        } else if (savefileId > 0) {
            cache.packed[key] = data;
            delete cache.recovered[savefileId];
            warned.delete(Coop.name.toLowerCase() + ':' + savefileId);
            if (writing) writing.wrote = true;
        }
        cache.data[key] = json;
    };

    const _loadFromWeb = StorageManager.loadFromWebStorage;
    StorageManager.loadFromWebStorage = function (savefileId) {
        if (!routed(savefileId)) return _loadFromWeb.call(this, savefileId);
        ensureIndex();
        const key = keyOf(savefileId);
        if (key in cache.data) return cache.data[key];
        if (savefileId === 0) return loadGlobal();
        if (!cache.exists[key]) return null;
        if (!(key in cache.packed)) {
            const res = Coop.fetchSync('GET', base() + key);
            if (res.status !== 200) return null;
            cache.packed[key] = res.text;
        }
        cache.data[key] = unpack(cache.packed[key]);
        return cache.data[key];
    };

    const _webExists = StorageManager.webStorageExists;
    StorageManager.webStorageExists = function (savefileId) {
        if (!routed(savefileId)) return _webExists.call(this, savefileId);
        ensureIndex();
        return !!(cache.exists[keyOf(savefileId)] || cache.recovered[savefileId]);
    };

    const _removeWeb = StorageManager.removeWebStorage;
    StorageManager.removeWebStorage = function (savefileId) {
        if (!routed(savefileId)) return _removeWeb.call(this, savefileId);
        // The engine deletes a slot when writing it fails, counting on a
        // backup copy. Here the host still holds the last good file; keep it.
        if (saving) return;
        ensureIndex();
        const key = keyOf(savefileId);
        Coop.fetchSync('DELETE', base() + key);
        if (savefileId >= 0 && cache.exists['previous' + savefileId]) {
            Coop.fetchSync('DELETE', base() + 'previous' + savefileId);
            delete cache.exists['previous' + savefileId];
            delete cache.recovered[savefileId];
        }
        warned.delete(Coop.name.toLowerCase() + ':' + savefileId);
        delete cache.packed[key];
        delete cache.exists[key];
        delete cache.data[key];
    };

    // The engine's backup copies exist to survive a failed local write; the
    // host writes each file atomically, so they are skipped.
    for (const name of ['backup', 'cleanBackup', 'restoreBackup']) {
        const orig = StorageManager[name];
        StorageManager[name] = function (savefileId) {
            if (routed(savefileId)) return;
            return orig.call(this, savefileId);
        };
    }
    const _backupExists = StorageManager.backupExists;
    StorageManager.backupExists = function (savefileId) {
        return routed(savefileId) ? false : _backupExists.call(this, savefileId);
    };

    Coop.on('offline', function () { accepted = ''; });

    // A different name means a different set of save files.
    const _setName = Coop.setName;
    Coop.setName = function (name) {
        const before = Coop.name;
        _setName.call(this, name);
        if (before !== Coop.name) {
            const scene = SceneManager._scene;
            if (scene instanceof Scene_Title && scene._commandWindow) scene._commandWindow.refresh();
        }
    };

    // The host lets this tab at its saves once it has taken the name.
    Coop.on('nameok', function (msg) {
        accepted = String(msg.name || '');
        cache.name = null;
        const scene = SceneManager._scene;
        if (scene instanceof Scene_Title && scene._commandWindow) scene._commandWindow.refresh();
        tellWhoseSaves(20);
    });

    Coop.on('appstate', function () { if (accepted && !toldWhose) tellWhoseSaves(20); });

    // Saves go by name: back under a new one, this PC's saves seem gone.
    // Said at the title (the name is often taken before the title is up).
    let toldWhose = false;
    function tellWhoseSaves(triesLeft) {
        if (toldWhose) return;
        let savedAs = '';
        try { savedAs = localStorage.getItem('fhcoop.savedAs') || ''; } catch (e) { /* storage blocked */ }
        if (!savedAs && Coop.lastAppState && Array.isArray(Coop.lastAppState.savedPlayers)) {
            const names = Coop.lastAppState.savedPlayers.filter((n) => String(n).toLowerCase() !== accepted.toLowerCase());
            if (names.length) savedAs = names.join(', ');
        }
        if (!savedAs || savedAs.toLowerCase() === accepted.toLowerCase()) return;
        // The title still exists during the fade to a resumed map. A late
        // name hint there would replace the reason for returning with 1 HP.
        if (!(SceneManager._scene instanceof Scene_Title) || SceneManager.isSceneChanging() || !Coop.toast) {
            if (triesLeft > 0) setTimeout(function () { tellWhoseSaves(triesLeft - 1); }, 500);
            return;
        }
        ensureIndex();
        toldWhose = true;
        if (!Object.keys(cache.exists).some((k) => k !== 'global')) Coop.toast('Your saves are under the name ' + savedAs + '.', 9000);
    }

    //--- saving together ----------------------------------------------------

    let quiet = false; // true while saving because someone else did
    let pending = null; // { slot, stamp, by, runId }
    let saving = false;
    let saveWhy = ''; // why the last write failed, if it did
    // What the slot held before this page's last bed in a run: { slot, stamp, file, info }. The host can
    // still answer that it could not keep the world for that bed (savefail), and then the slot goes back
    // to it. Otherwise "did not write" was untrue and the last good save gave way to one that carries on
    // into an empty world (11/24 review).
    let before = null;

    function failSave(alongside) {
        const why = saveWhy || 'it did not write';
        const text = alongside
            ? 'The save with ' + (pending && pending.by || 'them') + ' did not write (' + why + '). Save from the menu when you can.'
            : 'Your save did not write (' + why + '). Try again.';
        if (Coop.toast) Coop.toast(text, 8000);
        Coop.note((alongside ? 'save alongside failed: ' : 'save failed: ') + why);
    }

    const _saveGame = DataManager.saveGame;
    DataManager.saveGame = function (savefileId) {
        // Alongside keeps the saver's number. In a run a new bed takes the host's clock.
        // Alone, this page's own: there is no other save to sort it against (11/22).
        const stamp = quiet && pending ? pending.stamp : (Coop.world.live ? Coop.now() : Date.now());
        Coop.world.saveStamp = stamp;
        before = null;
        saving = true;
        saveWhy = '';
        let ok = false;
        // The engine usually catches a failed write and returns false. A throw still has to be said (11/22).
        try {
            if (routed(savefileId)) {
                const info = (DataManager.loadGlobalInfo() || [])[savefileId];
                const file = StorageManager.load(savefileId);
                if (cache.name !== Coop.name || (cache.exists.global && !('global' in cache.data)) ||
                    (cache.exists[keyOf(savefileId)] && !(keyOf(savefileId) in cache.data))) {
                    throw new Error('could not read the existing save');
                }
                writing = { slot: savefileId, stamp, file, info };
            }
            ok = _saveGame.call(this, savefileId);
        }
        catch (e) { ok = false; if (!saveWhy) saveWhy = String(e && e.message || 'it did not write').slice(0, 180); }
        finally { saving = false; }
        const old = writing;
        writing = null;
        if (ok && Coop.world.live && !quiet) before = old;
        if (!ok && old && old.wrote) putBack(old);
        // AI partners share the host's browser storage: only a person's saves count.
        if (ok && !Coop.isBot) try { localStorage.setItem('fhcoop.savedAs', Coop.name); } catch (e) { /* storage blocked */ }
        if (ok && Coop.world.live && !quiet) Coop.send({ t: 'savepoint', slot: savefileId, stamp, by: Coop.name, runId: Coop.world.runId });
        if (!ok && !quiet) failSave(false);
        return ok;
    };

    // The host's PC could not keep the world for this bed: the save here would carry on into an empty one.
    Coop.on('savefail', function (msg) {
        saveWhy = String(msg && msg.why || '');
        if (before && Number(msg && msg.stamp) === before.stamp) putBack(before);
        before = null;
        failSave(false);
    });
    function putBack(b) {
        try {
            const info = DataManager.loadGlobalInfo() || [];
            if (b.file != null) {
                StorageManager.save(b.slot, b.file);
                info[b.slot] = b.info;
            } else {
                StorageManager.remove(b.slot);
                info[b.slot] = null;
            }
            DataManager.saveGlobalInfo(info);
            Coop.note('save ' + b.slot + ' put back as it was');
        } catch (e) { Coop.note('could not put save ' + b.slot + ' back: ' + (e && e.message)); }
    }

    Coop.on('savepoint', function (msg) {
        if (Coop.world.live && msg.runId === Coop.world.runId) pending = { slot: msg.slot, stamp: msg.stamp, by: msg.by, runId: msg.runId };
    });

    // A save owed to one run must never land in another game.
    const _leave = Coop.world.leave;
    Coop.world.leave = function () {
        pending = null;
        _leave.call(this);
    };

    const _makeSavefileInfo = DataManager.makeSavefileInfo;
    DataManager.makeSavefileInfo = function () {
        const info = _makeSavefileInfo.call(this);
        info.coopRun = Coop.world.runId || '';
        info.coopStamp = Coop.world.saveStamp || 0;
        if (writing && writing.checksum != null) info.coopChecksum = writing.checksum;
        return info;
    };

    // The slot the other player chose, unless this player keeps a save from
    // a different game there; then the first slot that is free or already
    // belongs to this run.
    function slotFor(wanted) {
        const info = DataManager.loadGlobalInfo() || [];
        const usable = (i) => !info[i] || info[i].coopRun === Coop.world.runId;
        if (usable(wanted)) return wanted;
        for (let i = 1; i <= DataManager.maxSavefiles(); i++) if (usable(i)) return i;
        return 0;
    }

    function safeToSave() {
        return Coop.world.live && !Coop.dead && !Coop.battle && SceneManager._scene instanceof Scene_Map
            && !Coop.tableBusy() && !SceneManager.isSceneChanging()
            && !$gameMap.isEventRunning() && !$gamePlayer.isTransferring() && !$gameMessage.isBusy();
    }

    function saveAlongside() {
        quiet = true;
        let ok = false;
        const slot = slotFor(pending.slot);
        if (!slot) {
            const by = pending.by;
            pending = null;
            quiet = false;
            Coop.note('save alongside skipped: all save slots belong to other runs');
            if (Coop.toast) Coop.toast(by + ' saved, but all your save slots belong to other runs. Nothing was overwritten; free a slot or save from the menu.', 9000);
            return;
        }
        try {
            $gameSystem.onBeforeSave();
            ok = DataManager.saveGame(slot);
        } catch (e) { console.error('[coop] could not save alongside', e); }
        quiet = false;
        if (ok) {
            StorageManager.cleanBackup(slot);
            Coop.toast(pending.by + ' saved. ' + (Coop.dead ? 'You were saved with them as you are, in your slot ' : 'Your progress is in slot ') + slot + '.', Coop.dead ? 5000 : 3500);
        } else failSave(true);
        pending = null;
    }

    const _mapUpdate = Scene_Map.prototype.update;
    Scene_Map.prototype.update = function () {
        _mapUpdate.call(this);
        if (pending && pending.runId !== Coop.world.runId) pending = null;
        if (pending && safeToSave()) saveAlongside();
    };

    // The dead are saved too, as dead: everyone in a run then holds a save
    // from the same moment, and loading it brings back the same situation.
    const _deadUpdate = Scene_CoopDead.prototype.update;
    Scene_CoopDead.prototype.update = function () {
        _deadUpdate.call(this);
        if (pending && pending.runId !== Coop.world.runId) pending = null;
        if (pending && Coop.dead && Coop.world.live && !SceneManager.isSceneChanging()) saveAlongside();
    };

    // With a partner already playing a run this player has a save of,
    // Continue opens on the save from the moment they carried on from.
    const _firstIndex = Scene_Load.prototype.firstSavefileIndex;
    Scene_Load.prototype.firstSavefileIndex = function () {
        const on = Coop.world.on;
        const slot = on ? Coop.world.slotsOf(on.runId)[on.stamp] : 0;
        return slot ? slot - 1 : _firstIndex.call(this);
    };
})();
